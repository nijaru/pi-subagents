/** Shared model catalog and workspace resources for in-process child sessions. */
import {
  createAgentSession, createExtensionRuntime, DefaultResourceLoader, getAgentDir, ModelRuntime, SettingsManager,
  type LoadExtensionsResult, type ModelRegistry, type ResourceLoader, type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOLS, isMcpTool, MCP_RESOURCE_TOOLS } from "./limits.ts";
import type { ChildTask } from "./types.ts";

const DELEGATION_TOOLS = ["subagent", "subagent_control"];
const builtins = new Set<string>(BUILTIN_TOOLS);

function leafExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  return {
    ...base,
    extensions: base.extensions.filter(ext => !DELEGATION_TOOLS.some(name => ext.tools.has(name))),
  };
}

interface Workspace {
  loader: DefaultResourceLoader;
  hasExtensions: boolean;
  initial?: LoadExtensionsResult;
}

/** Keep session bindings and a fork's inherited prompt out of the shared resources. */
function sessionResources(loader: ResourceLoader, extensions: LoadExtensionsResult, prompt?: string): ResourceLoader {
  return {
    getSystemPrompt: () => prompt ?? loader.getSystemPrompt(),
    getAppendSystemPrompt: () => prompt === undefined ? loader.getAppendSystemPrompt() : [],
    getExtensions: () => extensions,
    getSkills: () => loader.getSkills(),
    getPrompts: () => loader.getPrompts(),
    getThemes: () => loader.getThemes(),
    getAgentsFiles: () => loader.getAgentsFiles(),
    getSystemPromptSource: () => loader.getSystemPromptSource(),
    getAppendSystemPromptSources: () => loader.getAppendSystemPromptSources(),
    extendResources: paths => loader.extendResources(paths),
    reload: options => loader.reload(options),
  };
}

export class SubagentRuntime {
  private ownedRuntime?: Promise<ModelRuntime>;
  private readonly loaders = new Map<string, Promise<Workspace>>();

  constructor(private readonly injectedRuntime?: ModelRuntime) {}

  private async models(): Promise<ModelRuntime> {
    if (this.injectedRuntime) return this.injectedRuntime;
    return this.ownedRuntime ??= ModelRuntime.create({ refreshOnCreate: true }).catch(error => {
      this.ownedRuntime = undefined;
      throw error;
    });
  }

  async syncProviders(registry: ModelRegistry): Promise<void> {
    const runtime = await this.models();
    const registered = new Set(runtime.getRegisteredProviderIds());
    for (const id of registry.getRegisteredProviderIds()) {
      if (registered.has(id)) continue;
      const config = registry.getRegisteredProviderConfig(id);
      if (config) {
        runtime.registerProvider(id, config);
      } else {
        const native = registry.getRegisteredNativeProvider(id);
        if (native) runtime.registerNativeProvider(native);
      }
    }
  }

  private async resources(task: ChildTask, settingsManager: SettingsManager): Promise<ResourceLoader> {
    const { cwd, trusted = false, systemPrompt } = task;
    const configured = task.tools.some(tool => !builtins.has(tool));
    const key = `${cwd}\0${configured ? "1" : "0"}\0${trusted ? "1" : "0"}`;
    const options = { cwd, agentDir: getAgentDir(), settingsManager, noExtensions: !configured };
    const trust = configured ? { resolveProjectTrust: () => Promise.resolve(trusted) } : undefined;
    let pending = this.loaders.get(key);
    if (!pending) {
      let initial: LoadExtensionsResult | undefined;
      const loader = new DefaultResourceLoader({
        ...options,
        disabledBuiltinExtensions: configured ? undefined : ["mcp"],
        extensionsOverride: base => {
          initial = leafExtensions(base);
          return { ...base, extensions: [], runtime: createExtensionRuntime() };
        },
      });
      pending = loader.reload(trust).then(() => {
        const workspace = { loader, initial, hasExtensions: !!initial?.extensions.length };
        initial = undefined;
        return workspace;
      }, error => {
        this.loaders.delete(key);
        throw error;
      });
      this.loaders.set(key, pending);
    }
    const workspace = await pending;
    // Pi binds actions into each extension's closure and invalidates it on dispose.
    // Only one session can claim the bindings from the shared discovery pass.
    let extensions = workspace.initial;
    workspace.initial = undefined;
    if (!extensions && workspace.hasExtensions) {
      const bindings = new DefaultResourceLoader({
        ...options, extensionsOverride: leafExtensions,
        noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      });
      await bindings.reload(trust);
      extensions = bindings.getExtensions();
    }
    extensions ??= { ...workspace.loader.getExtensions(), runtime: createExtensionRuntime() };
    return sessionResources(workspace.loader, extensions, systemPrompt);
  }

  async createSession(task: ChildTask, sessionManager: SessionManager, parentRegistry?: ModelRegistry) {
    if (parentRegistry) await this.syncProviders(parentRegistry);
    const modelRuntime = await this.models();
    let model;
    if (task.model !== undefined) {
      const slash = task.model.indexOf("/");
      if (slash > 0) model = modelRuntime.getModel(task.model.slice(0, slash), task.model.slice(slash + 1));
      if (!model) throw new Error(`Child model "${task.model}" not found. Specify an available provider/model-id.`);
    }
    const settingsManager = SettingsManager.create(task.cwd, getAgentDir(), { projectTrusted: task.trusted ?? false });
    const resourceLoader = await this.resources(task, settingsManager);
    const excludeTools = [...DELEGATION_TOOLS];
    if (!task.tools.some(isMcpTool)) excludeTools.push("mcp__*", ...MCP_RESOURCE_TOOLS);
    const { session } = await createAgentSession({
      cwd: task.cwd, modelRuntime, model, thinkingLevel: task.thinking,
      tools: task.tools.length ? [...task.tools] : undefined,
      noTools: task.tools.length ? undefined : "all",
      excludeTools, resourceLoader, sessionManager, settingsManager,
    });
    try {
      if (!session.model) throw new Error("Child has no selected model. Specify provider/model-id or configure a default model in Pi.");
      const selected = `${session.model.provider}/${session.model.id}`;
      if (task.model !== undefined && selected !== task.model) {
        throw new Error(`Child selected ${selected} instead of ${task.model}.`);
      }
      if (task.thinking !== undefined && session.thinkingLevel !== task.thinking) {
        throw new Error(`Child thinking ${session.thinkingLevel} does not match requested ${task.thinking}.`);
      }
      return { session, model: selected, thinking: session.thinkingLevel };
    } catch (error) {
      await session.dispose();
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.loaders.clear();
    const owned = this.ownedRuntime;
    this.ownedRuntime = undefined;
    if (owned) await (await owned).dispose();
  }
}

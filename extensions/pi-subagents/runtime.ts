/** Shared model catalog and workspace resources for in-process child sessions. */
import {
  createAgentSession, createCodemodeExtension, createExtensionRuntime, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, ModelRuntime, SettingsManager,
  type AgentSession, type ExtensionFactory, type LoadExtensionsResult, type ModelRegistry, type ResourceLoader, type SessionManager, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOLS, isMcpTool, MAX_WORKSPACES, MCP_RESOURCE_TOOLS } from "./limits.ts";
import type { ChildTask } from "./types.ts";

const DELEGATION_TOOLS = ["subagent", "subagent_control"];
const builtins = new Set<string>(BUILTIN_TOOLS);

function leafExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  return {
    ...base,
    extensions: base.extensions.filter(ext => !DELEGATION_TOOLS.some(name => ext.tools.has(name))),
  };
}

/** Pi binds even an empty extension runtime to the live session. Share only discovery. */
function sessionResources(loader: ResourceLoader): ResourceLoader {
  const extensions = { ...loader.getExtensions(), runtime: createExtensionRuntime() };
  return {
    getSystemPrompt: () => loader.getSystemPrompt(),
    getAppendSystemPrompt: () => loader.getAppendSystemPrompt(),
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

function factories({ tools, systemPrompt }: ChildTask) {
  const builtin = (name: string, factory: ExtensionFactory) => ({ name, factory, builtin: true as const, replaceable: true });
  const entries: (ReturnType<typeof builtin> | ExtensionFactory)[] = [];
  if (tools.includes("codemode")) entries.push(builtin("codemode", createCodemodeExtension()));
  if (tools.includes("tool_search")) entries.push(builtin("tool-search", createToolSearchExtension()));
  if (tools.some(isMcpTool)) entries.push(builtin("mcp", createMcpExtension()));
  // A custom preamble still gets model, cwd, skills and project sections. Pi's
  // before_agent_start override projects the exact rendered text onto the request.
  if (systemPrompt !== undefined) entries.push(pi => {
    pi.on("before_agent_start", () => ({ systemPrompt }));
  });
  return entries;
}

async function awaitMcpTools(session: AgentSession, loaded: LoadExtensionsResult, task: ChildTask) {
  const mcp = loaded.extensions.find(ext => ext.path === "builtin:mcp");
  if (!mcp) return;
  // MCP starts connections asynchronously. Run only its one-time direct-server
  // barrier early, not the workspace's input or before_agent_start hooks.
  const ctx = session.extensionRunner.createCommandContext();
  const options = ctx.getSystemPromptOptions();
  for (const handler of mcp.handlers.get("before_agent_start") ?? []) {
    await handler({ type: "before_agent_start", messageType: "user", prompt: task.prompt,
      systemPrompt: ctx.getSystemPrompt(), systemPromptOptions: { ...options, sections: { ...options.sections } } }, ctx);
  }
  // Indirect servers instead publish namespace readiness promises.
  const pending = [...loaded.runtime.pendingNamespaces.values()].filter(({ namespace }) =>
    task.tools.some(name => name.startsWith(`${namespace.name}__`) || (MCP_RESOURCE_TOOLS as readonly string[]).includes(name)));
  await Promise.allSettled(pending.map(entry => entry.ready));
}

export class SubagentRuntime {
  private ownedRuntime?: Promise<ModelRuntime>;
  private readonly loaders = new Map<string, Promise<DefaultResourceLoader>>();
  private readonly synced = new Map<string, object>();

  constructor(private readonly injectedRuntime?: ModelRuntime) {}

  private async models(): Promise<ModelRuntime> {
    if (this.injectedRuntime) return this.injectedRuntime;
    if (typeof ModelRuntime.prototype.dispose !== "function") {
      throw new Error("In-process subagents require Pi 1.11.0 or newer. Upgrade Pi and restart the session.");
    }
    return this.ownedRuntime ??= ModelRuntime.create({ refreshOnCreate: true }).catch(error => {
      this.ownedRuntime = undefined;
      throw error;
    });
  }

  async syncProviders(registry: ModelRegistry): Promise<void> {
    const runtime = await this.models();
    const ids = new Set(registry.getRegisteredProviderIds());
    for (const id of this.synced.keys()) {
      if (!ids.has(id)) {
        runtime.unregisterProvider(id);
        this.synced.delete(id);
      }
    }
    for (const id of ids) {
      const config = registry.getRegisteredProviderConfig(id);
      const native = config ? undefined : registry.getRegisteredNativeProvider(id);
      const registration = config ?? native;
      if (!registration || registration === this.synced.get(id)) continue;
      // Pi merges re-registrations. Remove the old snapshot so deleted fields stay deleted.
      if (this.synced.delete(id)) runtime.unregisterProvider(id);
      if (config) runtime.registerProvider(id, config);
      else if (native) runtime.registerNativeProvider(native);
      this.synced.set(id, registration);
    }
  }

  private async resources(task: ChildTask, settingsManager: SettingsManager): Promise<ResourceLoader> {
    const { cwd, trusted = false } = task;
    const configured = task.tools.some(tool => !builtins.has(tool));
    const options = { cwd, agentDir: getAgentDir(), settingsManager, noExtensions: !configured };
    // Extension bindings and resources_discover additions belong to one session.
    if (configured || task.systemPrompt !== undefined) {
      const loader = new DefaultResourceLoader({
        ...options, extensionFactories: factories(task), extensionsOverride: leafExtensions,
      });
      await loader.reload({ resolveProjectTrust: () => Promise.resolve(trusted) });
      return loader;
    }
    const key = `${cwd}\0${trusted}`;
    let pending = this.loaders.get(key);
    if (pending) {
      this.loaders.delete(key);
    } else {
      const loader = new DefaultResourceLoader(options);
      pending = loader.reload().then(() => loader, error => {
        if (this.loaders.get(key) === pending) this.loaders.delete(key);
        throw error;
      });
      if (this.loaders.size >= MAX_WORKSPACES) this.loaders.delete(this.loaders.keys().next().value!);
    }
    this.loaders.set(key, pending);
    return sessionResources(await pending);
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
    // Existing history otherwise takes precedence over per-model defaults. Preserve
    // linked thinking entries and let the SDK clamp the fresh default to the model.
    const thinkingLevel = task.thinking ?? ((task.forked || task.resumedFrom) && model
      ? settingsManager.getModelThinkingLevel(model.provider, model.id) ?? settingsManager.getDefaultThinkingLevel() ?? "medium"
      : undefined);
    const tools = [...task.tools];
    let captured: { value: unknown } | undefined;
    const replyTool: ToolDefinition | undefined = task.schema && {
      name: "reply", label: "Reply",
      description: "Submit the final structured JSON response matching the required schema.",
      promptSnippet: "Submit the final structured JSON answer (required).",
      promptGuidelines: ["Call reply once with valid JSON matching its schema when your answer is ready."],
      parameters: task.schema as any,
      constrainedSampling: { type: "json_schema", strict: "prefer" },
      async execute(_id, params) {
        captured = { value: params };
        return { content: [{ type: "text", text: "Reply recorded." }], details: {} };
      },
    };
    if (replyTool) tools.push(replyTool.name);
    const { session } = await createAgentSession({
      cwd: task.cwd, modelRuntime, model, thinkingLevel,
      customTools: replyTool ? [replyTool] : undefined,
      tools: tools.length ? tools : undefined,
      noTools: tools.length ? undefined : "all",
      excludeTools, resourceLoader, sessionManager, settingsManager,
    });
    const loaded = resourceLoader.getExtensions();
    const shutdown = loaded.extensions.length ? async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } : undefined;
    try {
      if (shutdown) {
        // Omitting uiContext selects Pi's noOpUIContext (dialogs cancel, hasUI=false).
        await session.bindExtensions({ mode: "print" });
        await awaitMcpTools(session, loaded, task);
        // Late codemode/deferred registrations are callable but aren't declared
        // automatically. Apply the explicit selection once discovery has settled.
        session.setActiveToolsByName(tools);
      }
      const available = new Set([...session.getActiveToolNames(), ...session.getCallableToolNames()]);
      const missing = tools.filter(name => !available.has(name));
      if (missing.length) throw new Error(`Child tools unavailable: ${missing.join(", ")}.`);
      if (!session.model) throw new Error("Child has no selected model. Specify provider/model-id or configure a default model in Pi.");
      const selected = `${session.model.provider}/${session.model.id}`;
      if (task.model !== undefined && selected !== task.model) {
        throw new Error(`Child selected ${selected} instead of ${task.model}.`);
      }
      if (task.thinking !== undefined && session.thinkingLevel !== task.thinking) {
        throw new Error(`Child thinking ${session.thinkingLevel} does not match requested ${task.thinking}.`);
      }
      return { session, shutdown, model: selected, thinking: session.thinkingLevel, getReply: replyTool ? () => captured : undefined };
    } catch (error) {
      try { await shutdown?.(); } finally { await session.dispose(); }
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.loaders.clear();
    this.synced.clear();
    const owned = this.ownedRuntime;
    this.ownedRuntime = undefined;
    if (owned) await (await owned).dispose();
  }
}

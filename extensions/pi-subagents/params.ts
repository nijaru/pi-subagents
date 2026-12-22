/** Tool schemas, argument validation, tool selection, and cwd resolution. */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { MAX_LABEL_CHARS, MAX_PROMPT_BYTES, MAX_TOOLS } from "./limits.ts";
import { THINKING_LEVELS, type LaunchOptions } from "./types.ts";

export const BUILTIN_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
const READ_ONLY = new Set<string>(BUILTIN_READ_TOOLS);

// Structural schema only: strict-tool backends differ on numeric/string
// constraints. Runtime validation owns limits and command-specific rules.
export const SubagentParamsSchema = Type.Object({
  prompt: Type.String({ description: "Self-contained task with evidence, scope, constraints, expected output, and checks; at most 100 KiB UTF-8." }),
  label: Type.Optional(Type.String({ description: "Short name for reports and the UI, at most 80 characters on one line." })),
  background: Type.Optional(Type.Boolean({ description: "Return a handle immediately and deliver the report into this conversation when the child finishes. Default false: block until the child finishes." })),
  tools: Type.Optional(Type.Array(Type.String(), {
    description: "Omit for the parent's active read-only built-ins (often just read). An explicit list is exact: up to 64 active or callable parent tools, no delegation. [] is reasoning-only.",
  })),
  model: Type.Optional(Type.String({ description: "Exact provider/model-id; omitted inherits the parent model." })),
  thinking: Type.Optional(Type.Enum(THINKING_LEVELS, { type: "string", description: "Levels vary by model. Omit unless known: same model inherits parent effort, others use their default." })),
  cwd: Type.Optional(Type.String({ description: "Working directory, absolute or relative to the parent cwd. Concurrent writers need separate worktrees." })),
  persist: Type.Optional(Type.Boolean({ description: "Save this conversation so it can be resumed by handle. Default false; may store sensitive data." })),
  resume: Type.Optional(Type.String({ description: "Latest saved run handle (sa-N). Stays saved. Send only resume and prompt, optionally label, background or trustProject." })),
  trustProject: Type.Optional(Type.Boolean({ description: "Pass one-shot --approve so child project resources load. Parent trust is not inherited." })),
  fullConfig: Type.Optional(Type.Boolean({ description: "Load extensions and MCP for read-only or reasoning-only work. Required for extension-provided models." })),
}, { additionalProperties: false });

export const ControlParamsSchema = Type.Object({
  action: Type.Enum(["status", "steer", "stop"] as const, { type: "string",
    description: "status lists runs or reads one report. steer queues a correction for a running child only. stop cancels and returns its report.",
  }),
  id: Type.Optional(Type.String({ description: "Run handle (sa-N). Required for steer and stop." })),
  message: Type.Optional(Type.String({ description: "steer only: correction for the current run, at most 100 KiB UTF-8." })),
}, { additionalProperties: false });

export type SubagentParams = Static<typeof SubagentParamsSchema>;
export type ControlParams = Static<typeof ControlParamsSchema>;

export function childProfile(tools: readonly string[], fullConfig?: boolean, trustProject?: boolean): { configured: boolean } {
  // Mutation and custom tools must run with configured policy hooks rather
  // than a bare built-in that silently bypasses them.
  const configured = fullConfig === true || trustProject === true || tools.some((tool) => !READ_ONLY.has(tool));
  return { configured };
}

export function selectTools(requested: string[] | undefined, active: string[], callable: readonly string[]): string[] {
  const defaults = BUILTIN_READ_TOOLS.filter((name) => active.includes(name));
  const tools = requested ?? defaults;
  if (requested === undefined && tools.length === 0) throw new Error("No default child tools are active. Specify tools: [] for a reasoning-only task.");
  if (tools.some((name) => name === "subagent" || name === "subagent_control")) throw new Error("Children are leaves: subagent tools cannot be delegated.");
  const eligible = new Set([...active, ...callable]);
  const unavailable = tools.filter((name) => !eligible.has(name));
  if (unavailable.length) {
    const hint = defaults.length && tools.every((name) => READ_ONLY.has(name))
      ? ` Omit tools to use this parent's read-only defaults: ${defaults.join(", ")}.`
      : "";
    throw new Error(`Child tools must be active or callable in the parent: ${unavailable.join(", ")}.${hint}`);
  }
  return [...tools];
}

/** Resolve parent defaults once; resume never re-reads the parent's current settings. */
export function resolveLaunch(params: SubagentParams, active: string[], ctx: ExtensionToolContext): LaunchOptions {
  validateSubagent(params);
  if (params.resume !== undefined) {
    return {
      prompt: params.prompt, resume: params.resume.trim(), label: params.label?.trim(),
      background: params.background === true, trustProject: params.trustProject,
    };
  }
  const tools = selectTools(params.tools, active, ctx.tools.map((tool) => tool.name));
  const cwd = resolveCwd(ctx.cwd || process.cwd(), params.cwd);
  const parent = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
  const model = params.model?.trim() ?? parent;
  const thinking = params.thinking ?? (model === parent ? ctx.thinkingLevel : undefined);
  if (params.thinking !== undefined && model) {
    const slash = model.indexOf("/");
    const known = model === parent ? ctx.model : ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
    if (known) {
      const levels = getSupportedThinkingLevels(known);
      if (!levels.includes(params.thinking)) {
        throw new Error(`Child model ${model} does not support thinking ${params.thinking}; omit thinking or choose: ${levels.join(", ")}.`);
      }
    }
  }
  return { ...params, label: params.label?.trim(), background: params.background === true, tools, cwd, model, thinking };
}

function stringLimit(value: string | undefined, name: string, maximum: number): void {
  if (value === undefined) return;
  let length = 0;
  for (const _ of value) {
    if (++length > maximum) throw new Error(`${name} must be at most ${maximum} characters.`);
  }
  if (!length) throw new Error(`${name} must not be empty.`);
}

function byteLimit(value: string | undefined, name: string, maximum: number): void {
  if (value !== undefined && Buffer.byteLength(value, "utf8") > maximum) throw new Error(`${name} must be at most ${maximum} bytes.`);
}

export function validateSubagent(params: SubagentParams): void {
  if (!params.prompt.trim()) throw new Error("prompt must not be blank.");
  byteLimit(params.prompt, "prompt", MAX_PROMPT_BYTES);
  stringLimit(params.label, "label", MAX_LABEL_CHARS);
  if (params.label !== undefined) {
    if (!params.label.trim()) throw new Error("label must not be blank.");
    // oxlint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/u.test(params.label)) {
      throw new Error("label must be one line without control or bidi characters.");
    }
  }
  if (params.resume !== undefined) {
    if (!/^sa-\d+$/.test(params.resume.trim())) throw new Error("resume requires a run handle (sa-N), not a session path.");
    const overrides = (["tools", "model", "thinking", "cwd", "persist", "fullConfig"] as const)
      .filter(key => params[key] !== undefined);
    if (overrides.length) {
      throw new Error(`resume inherits the saved configuration; omit ${overrides.join(", ")}. Use {resume, prompt}.`);
    }
  }
  stringLimit(params.cwd, "cwd", 4096);
  if (params.cwd !== undefined && !params.cwd.trim()) throw new Error("cwd must not be blank.");
  stringLimit(params.model, "model", 512);
  if (params.model !== undefined && !/^[^/\s]+\/\S+$/.test(params.model.trim())) throw new Error("Child model must use provider/model-id.");
  if (params.tools !== undefined) {
    if (params.tools.length > MAX_TOOLS) throw new Error(`tools must contain at most ${MAX_TOOLS} entries.`);
    if (new Set(params.tools).size !== params.tools.length) throw new Error("tools must contain unique values.");
    for (const name of params.tools) {
      if (!name || name.length > 256 || !/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(name)) throw new Error(`Invalid tool name: ${name}`);
    }
  }
}

export function validateControl(params: ControlParams): void {
  stringLimit(params.id, "id", 128);
  if (params.id !== undefined && !params.id.trim()) throw new Error("id must not be blank.");
  byteLimit(params.message, "message", MAX_PROMPT_BYTES);
  if (params.action !== "status" && !params.id?.trim()) throw new Error(`${params.action} requires id.`);
  if (params.action === "steer") {
    if (!params.message?.trim()) throw new Error("steer requires a non-blank message.");
  } else if (params.message !== undefined) {
    throw new Error("message is only accepted by steer.");
  }
}

export function resolveCwd(parentCwd: string, requested: string | undefined): string {
  const directory = path.resolve(parentCwd, requested ?? ".");
  let stats: fs.Stats;
  try {
    stats = fs.statSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") throw new Error(`Working directory is not a directory: ${directory}`);
    if (code === "ENOENT") throw new Error(`Working directory does not exist: ${directory}`);
    throw new Error(`Cannot access working directory: ${directory}`);
  }
  if (!stats.isDirectory()) throw new Error(`Working directory is not a directory: ${directory}`);
  return fs.realpathSync.native(directory);
}

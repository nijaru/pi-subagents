/** Tool schemas, argument validation, tool selection, and cwd resolution. */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionToolContext, FileEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { BUILTIN_READ_TOOLS, BUILTIN_TOOLS, MAX_LABEL_CHARS, MAX_PROMPT_BYTES, MAX_SCHEMA_BYTES, MAX_TOOLS } from "./limits.ts";
import { THINKING_LEVELS, type LaunchOptions } from "./types.ts";

const delegationTools = new Set(["subagent", "subagent_control"]);

// Structural schema only: strict-tool backends differ on numeric/string
// constraints. Runtime validation owns limits and command-specific rules.
export const SubagentParamsSchema = Type.Object({
  prompt: Type.String({ description: "Self-contained task with evidence, scope, constraints, expected output, and checks; at most 100 KiB UTF-8." }),
  schema: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
    description: "JSON Schema object (type: 'object') for structured output. Gives the child a reply tool and returns its validated JSON.",
  })),
  label: Type.Optional(Type.String({ description: "Short name for reports and the UI, at most 80 characters on one line." })),
  fork: Type.Optional(Type.Boolean({ description: "Start from the parent's current branch, system prompt and active tools instead of a fresh conversation." })),
  resume: Type.Optional(Type.String({ description: "Continue the latest retained handle (sa-N) in memory. Omit fork and cwd." })),
  background: Type.Optional(Type.Boolean({ description: "Return a handle immediately and deliver the report into this conversation when the child finishes. Default false: block until the child finishes." })),
  tools: Type.Optional(Type.Array(Type.String(), {
    description: "Fresh defaults to read, grep, find, ls. Fork inherits active tools; resume keeps prior tools. Select up to 64 built-ins or active/callable parent tools, excluding delegation. [] is reasoning-only.",
  })),
  model: Type.Optional(Type.String({ description: "Exact provider/model-id; defaults to the parent model or the resumed child's model." })),
  thinking: Type.Optional(Type.Enum(THINKING_LEVELS, { type: "string", description: "See subagent_control models for supported levels. Defaults to prior effort on resume, parent effort for the same model, otherwise the model default." })),
  cwd: Type.Optional(Type.String({ description: "Working directory, absolute or relative to the parent cwd. Concurrent writers need separate worktrees." })),
}, { additionalProperties: false });

export const ControlParamsSchema = Type.Object({
  action: Type.Enum(["status", "models", "steer", "stop"] as const, { type: "string",
    description: "status lists runs or reads one report. models lists models and thinking levels. steer sends a correction for a running child only. stop cancels and returns its report.",
  }),
  id: Type.Optional(Type.String({ description: "Run handle (sa-N). Required for steer and stop." })),
  message: Type.Optional(Type.String({ description: "steer only: correction for the current run, at most 100 KiB UTF-8." })),
}, { additionalProperties: false });

export type SubagentParams = Static<typeof SubagentParamsSchema>;
export type ControlParams = Static<typeof ControlParamsSchema>;

export function selectTools(requested: readonly string[] | undefined, active: readonly string[], callable: readonly string[], fork = false): string[] {
  if (requested === undefined) {
    return fork ? active.filter(name => !delegationTools.has(name)) : [...BUILTIN_READ_TOOLS];
  }
  if (requested.some(name => delegationTools.has(name))) throw new Error("Children are leaves: subagent tools cannot be delegated.");
  const eligible = new Set([...BUILTIN_TOOLS, ...active, ...callable]);
  const unavailable = requested.filter(name => !eligible.has(name));
  if (unavailable.length) throw new Error(`Child tools must be built-in or active or callable in the parent: ${unavailable.join(", ")}.`);
  return [...requested];
}

/** Close outstanding calls in the copied prefix without changing the parent branch. */
export function buildForkEntries(ctx: ExtensionToolContext): FileEntry[] {
  const header = ctx.sessionManager.getHeader();
  const branch = ctx.sessionManager.getBranch();
  const entries: FileEntry[] = header ? [{ ...header, id: randomUUID(), parentSession: header.id }, ...branch] : [...branch];
  const answered = new Set<string>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult") {
      answered.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant") break;
    let parentId = branch.at(-1)!.id;
    for (const call of message.content) {
      if (call.type !== "toolCall" || answered.has(call.id)) continue;
      const timestamp = Date.now();
      const result: SessionMessageEntry = {
        type: "message", id: randomUUID(), parentId, timestamp: new Date(timestamp).toISOString(),
        message: {
          role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp, isError: false,
          content: [{ type: "text", text: "[delegated to subagent]" }],
        },
      };
      entries.push(result);
      parentId = result.id;
    }
    break;
  }
  return entries;
}

/** Resolve parent defaults once; resume never re-reads the parent's current settings. */
export function resolveLaunch(params: SubagentParams, active: string[], ctx: ExtensionToolContext): LaunchOptions {
  validateSubagent(params);
  const base = { prompt: params.prompt, schema: params.schema, label: params.label?.trim(), background: params.background === true };
  const parent = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
  const model = params.model?.trim() ?? (params.resume === undefined ? parent : undefined);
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
  const fork = params.fork === true;
  const tools = () => selectTools(params.tools, active, ctx.tools.map(tool => tool.name), fork);
  if (params.resume !== undefined) {
    return { ...base, resume: params.resume, model, thinking: params.thinking, tools: params.tools && tools() };
  }
  const thinking = params.thinking ?? (model && parent && model === parent ? ctx.thinkingLevel : undefined);
  return {
    ...base, model, thinking, tools: tools(), cwd: resolveCwd(ctx.cwd || process.cwd(), params.cwd),
    trusted: ctx.isProjectTrusted(), fork,
    ...(fork ? { forkEntries: buildForkEntries(ctx), systemPrompt: ctx.getSystemPrompt() } : {}),
  };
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
  const { schema } = params;
  if (schema !== undefined) {
    if (!schema || schema.type !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(schema))) {
      throw new Error("schema must be a plain JSON Schema object with type: 'object'.");
    }
    let json: string | undefined;
    try { json = JSON.stringify(schema); } catch { /* Cyclic references or BigInt. */ }
    if (json === undefined) throw new Error("schema must be JSON-serializable.");
    byteLimit(json, "schema", MAX_SCHEMA_BYTES);
    if (params.tools?.includes("reply")) throw new Error("schema supplies reply automatically; omit it from tools.");
  }
  stringLimit(params.label, "label", MAX_LABEL_CHARS);
  if (params.label !== undefined) {
    if (!params.label.trim()) throw new Error("label must not be blank.");
    // oxlint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/u.test(params.label)) {
      throw new Error("label must be one line without control or bidi characters.");
    }
  }
  if (params.resume !== undefined) {
    if (!/^sa-\d+$/.test(params.resume)) throw new Error("resume requires a run handle (sa-N).");
    if (params.fork !== undefined || params.cwd !== undefined) throw new Error("resume cannot be combined with fork or cwd.");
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
  if (params.action === "models" && params.id !== undefined) throw new Error("models does not accept id.");
  if ((params.action === "steer" || params.action === "stop") && !params.id) throw new Error(`${params.action} requires id.`);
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

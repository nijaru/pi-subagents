/** Extension entry point: two tools, background report delivery, the /subagents command, and rendering. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { Check, Errors } from "typebox/value";
import { boundedError, reportText, statusText, summaryLine } from "./format.ts";
import { isChildProcess } from "./launch.ts";
import { SubagentManager } from "./manager.ts";
import {
  ControlParamsSchema, SubagentParamsSchema, resolveCwd, selectTools, validateControl, validateSubagent,
  type ControlParams, type SubagentParams,
} from "./params.ts";
import { renderChildCall, renderChildNotice, renderChildResult } from "./render.ts";
import { failed, type ChildResult, type ThinkingLevel } from "./types.ts";

function invalid(schema: typeof SubagentParamsSchema | typeof ControlParamsSchema, params: unknown): never {
  if (!Check(schema, params)) {
    const error = Errors(schema, params)[0]!;
    throw new Error(`Invalid subagent parameters: ${error.instancePath || "/"} ${error.message}`);
  }
  throw new Error("Invalid subagent parameters.");
}

function toolResult(results: ChildResult[], text: string, isError = results.some(failed)) {
  return {
    content: [{ type: "text" as const, text }],
    details: { results },
    isError,
  };
}

function recordUsage(pi: ExtensionAPI, result: ChildResult): void {
  if (!result.usage || result.usage.turns < 1 || !result.model) return;
  const separator = result.model.indexOf("/");
  if (separator < 1) return;
  const { turns: _turns, ...usage } = result.usage;
  try {
    pi.appendUsage({
      kind: "subagent",
      provider: result.model.slice(0, separator),
      model: result.model.slice(separator + 1),
      usage,
      ...(result.label ? { note: result.label } : {}),
    });
  } catch { /* Session ledger may be unavailable during shutdown. */ }
}

function notice(results: ChildResult[]): { customType: string; display: boolean; content: string; details: { results: ChildResult[] } } {
  return {
    customType: "subagent-result",
    display: true,
    content: results.map((result) => `Subagent report:\n${reportText(result)}`).join("\n\n---\n\n"),
    details: { results },
  };
}

export default function (pi: ExtensionAPI) {
  let closed = false;
  let pending: ChildResult[] = [];
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    if (closed || !pending.length) return;
    const batch = pending;
    pending = [];
    try {
      // Queues as a follow-up while busy and starts a turn when idle; Pi defers during settle.
      pi.sendMessage(notice(batch), { triggerTurn: true, deliverAs: "followUp" });
    } catch { /* Reports remain available through subagent_control status. */ }
  };

  const deliver = (result: ChildResult) => {
    if (closed) return;
    pending.push(result);
    if (scheduled) return;
    scheduled = true;
    setImmediate(flush);
  };

  const manager = new SubagentManager({
    onBackgroundResult: deliver,
    onUsage: (result) => recordUsage(pi, result),
  });

  pi.registerMessageRenderer("subagent-result", renderChildNotice);
  pi.on("session_tree", () => {
    pending = [];
    manager.disarmBackground();
  });
  pi.on("session_shutdown", () => {
    closed = true;
    pending = [];
    return manager.close();
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a self-contained task to a fresh Pi child in its own context. By default this tool blocks until the child finishes and returns its final report. Set background=true to return a handle immediately and have the report delivered into this conversation when the child finishes. Children cannot delegate.",
    parameters: SubagentParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "parallel",
    promptSnippet: "Delegate a fresh child: blocking by default, or background=true with a completion report.",
    promptGuidelines: [
      "Use subagent for independent work that benefits from a fresh context: give each child evidence, scope, constraints, expected output, and checks. Keep routine or tightly coupled work local and verify results yourself.",
      "Emit multiple subagent calls in one turn to run them in parallel; blocking calls return all reports together.",
      "Use background=true only for long independent work; keep working without polling. The report arrives as a message when the child finishes. Background work needs a live session; use blocking calls in print/JSON runs. Do not duplicate delegated work.",
      "Default tools are built-in read/grep/find/ls; request write or custom tools explicitly. Concurrent writers need separate worktrees: a tool allowlist is not a sandbox.",
      'Continue a stopped child saved with persist=true via subagent_control {"action":"send","id":"sa-N","message":"..."}; running children receive a steering instruction. Use stop to cancel and status to inspect.',
    ],
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = rawParams as SubagentParams;
      if (!Check(SubagentParamsSchema, params)) invalid(SubagentParamsSchema, params);
      validateSubagent(params);
      if (isChildProcess()) throw new Error("Children are leaves; nested subagent calls are not supported.");

      const activeTools = pi.getActiveTools();
      const callableTools = ctx.tools.map((tool) => tool.name);
      const tools = selectTools(params.tools, activeTools, callableTools);
      const cwd = resolveCwd(ctx.cwd || process.cwd(), params.cwd);
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const model = params.model?.trim() ?? parentModel;
      if (params.thinking !== undefined && model) {
        const separator = model.indexOf("/");
        const known = model === parentModel ? ctx.model : ctx.modelRegistry.find(model.slice(0, separator), model.slice(separator + 1));
        if (known) {
          const levels = getSupportedThinkingLevels(known);
          if (!levels.includes(params.thinking)) {
            throw new Error(`Child model ${model} does not support thinking ${params.thinking}; supported: ${levels.join(", ")}.`);
          }
        }
      }
      const thinking = (params.thinking ?? (model === parentModel ? ctx.thinkingLevel : undefined)) as ThinkingLevel | undefined;
      if (signal?.aborted) throw new Error("Subagent cancelled.");
      const started = manager.start({
        prompt: params.prompt,
        label: params.label?.trim(),
        background: params.background === true,
        cwd,
        tools,
        model,
        thinking,
        persist: params.persist,
        trustProject: params.trustProject,
        fullConfig: params.fullConfig,
      });
      if (params.background === true) {
        const text = `Started child ${started.handle}${params.label ? ` (${params.label.trim()})` : ""} in the background. Its report will be delivered here when it finishes; use subagent_control to inspect, steer, or stop it.`;
        return toolResult([started.snapshot], text, false);
      }
      const result = await manager.join(started.handle, signal);
      return toolResult([result], reportText(result), failed(result));
    },
    renderCall: renderChildCall,
    renderResult: renderChildResult,
  });

  pi.registerTool({
    name: "subagent_control",
    label: "Subagent control",
    description: "Control subagent children: status lists retained children or inspects one handle; send queues an instruction to a running child or resumes a stopped child saved with persist=true in the background; stop cancels a running child and returns its final report.",
    parameters: ControlParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    promptSnippet: "Inspect, steer/continue, or stop subagent children.",
    async execute(_toolCallId, rawParams, signal) {
      const params = rawParams as ControlParams;
      if (!Check(ControlParamsSchema, params)) invalid(ControlParamsSchema, params);
      validateControl(params);
      if (isChildProcess()) throw new Error("Children are leaves; nested subagent calls are not supported.");
      if (params.action === "status") {
        const results = manager.status(params.id?.trim());
        const text = params.id === undefined
          ? statusText(results)
          : results[0]!.status === "running" ? summaryLine(results[0]!) : reportText(results[0]!);
        return toolResult(results, text, false);
      }
      if (params.action === "stop") {
        const result = await manager.stop(params.id!.trim());
        return toolResult([result], reportText(result), false);
      }
      const sent = await manager.send(params.id!.trim(), params.message!, signal);
      const text = sent.mode === "steered"
        ? `Steering queued for ${sent.result.id}.`
        : `Resumed child ${sent.result.id} in the background. Its report will be delivered when it finishes.`;
      return toolResult([sent.result], text, false);
    },
    renderCall: renderChildCall,
    renderResult: renderChildResult,
  });

  pi.registerCommand("subagents", {
    description: "List retained children, clear finished entries, or stop a child",
    async handler(args, ctx) {
      const [action = "", id] = args.trim().split(/\s+/);
      if (action === "clear" && !id) {
        const removed = manager.pruneFinished();
        ctx.ui.notify(`Cleared ${removed} finished child${removed === 1 ? "" : "es"}.`, "info");
        return;
      }
      if (action === "stop" && id) {
        try {
          const result = await manager.stop(id);
          ctx.ui.notify(`${summaryLine(result)}\n${boundedError(result.error) ?? ""}`.trim(), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (action !== "") {
        ctx.ui.notify("Usage: /subagents [clear | stop <id>]", "info");
        return;
      }
      const results = manager.status();
      const running = results.filter((result) => result.status === "running").length;
      const header = results.length === 0
        ? "No retained child agents."
        : `${results.length} retained${running ? ` · ${running} running` : ""}`;
      ctx.ui.notify(`${header}\n${statusText(results)}`.trim(), "info");
    },
  });
}

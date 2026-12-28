/** Extension entry point: two tools, background report delivery, the /subagents command, and rendering. */
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Check, Errors } from "typebox/value";
import { modelsText, reportText, statusText, summaryLine } from "./format.ts";
import { SubagentRuntime } from "./runtime.ts";
import { SubagentManager } from "./manager.ts";
import {
  ControlParamsSchema, SubagentParamsSchema, resolveLaunch, validateControl,
} from "./params.ts";
import { renderChildCall, renderChildNotice, renderChildResult, renderDelegation, stripTerminalControls, toolRows } from "./render.ts";
import { failed, type ChildResult, type SubagentDetails } from "./types.ts";

function checkParams(schema: typeof SubagentParamsSchema | typeof ControlParamsSchema, params: unknown): void {
  if (Check(schema, params)) return;
  const error = Errors(schema, params)[0]!;
  throw new Error(`Invalid subagent parameters: ${error.instancePath || "/"} ${error.message}`);
}

function toolResult(results: ChildResult[], text: string, isError = results.some(failed)) {
  return {
    content: [{ type: "text" as const, text }],
    details: { results } satisfies SubagentDetails,
    isError,
  };
}

function recordUsage(pi: ExtensionAPI, result: ChildResult): void {
  if (!("appendUsage" in pi) || typeof pi.appendUsage !== "function") return;
  if (!result.usage || !result.model) return;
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
  const runtime = new SubagentRuntime();
  const manager = new SubagentManager({
    createSession: (task, session, registry) => runtime.createSession(task, session, registry),
    onBackgroundResults: (batch) => pi.sendMessage(notice(batch), { triggerTurn: true, deliverAs: "followUp" }),
    onUsage: (result) => recordUsage(pi, result),
  });

  pi.registerMessageRenderer("subagent-result", renderChildNotice);
  pi.on("session_tree", () => manager.cancelBackground());
  pi.on("agent_start", () => manager.setBusy(true));
  const boundary = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) => {
    if (ctx.signal?.aborted || event.outcome === "aborted" ||
        (event.type === "agent_before_settle" && event.outcome === "error")) {
      manager.cancelBackground();
      return;
    }
    // The report itself supplies runnable context after an assistant-only turn.
    if (event.outcome !== "completed") return;
    const reports = manager.takeReports();
    if (!reports.length) return;
    return {
      entries: [...event.entries, { type: "custom_message" as const, ...notice(reports) }],
      continue: true,
    };
  };
  pi.on("turn_end", boundary);
  pi.on("agent_before_settle", boundary);
  pi.on("agent_settled", (event) => {
    if (event.aborted) manager.cancelBackground();
    manager.setBusy(false);
  });
  pi.on("session_shutdown", async () => {
    await manager.close();
    await runtime.dispose();
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate to a Pi child. Start fresh by default, fork the current conversation, or resume a retained child in memory. Returns a report unless background=true. Each run gets a new handle. Children cannot delegate.",
    parameters: SubagentParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "parallel",
    promptSnippet: "Delegate fresh, fork, or resume. Blocks by default; background=true delivers a completion report.",
    promptGuidelines: [
      "Delegate independent work with a concrete scope, evidence, constraints, and expected checks. Verify results yourself. Keep tightly coupled work local.",
      "For parallel work, emit up to four blocking calls in one turn. Give concurrent writers separate worktrees.",
      "Fresh children get read, grep, find and ls. Use fork=true to share the current branch, system prompt and active non-delegation tools. Set tools explicitly to replace defaults; [] means reasoning only.",
      "For structured output, pass an object JSON Schema (up to 16 KiB) as schema on each run. The child gets reply automatically, even with tools: [].",
      "Use subagent_control with action=models to check available models and supported thinking levels.",
      "Use background=true only when you have other work and a live session. Do not poll or duplicate the work. Use blocking calls in print/JSON mode.",
      "Continue the latest retained handle in memory with subagent({resume, prompt}). You may override label, model, thinking and tools, but not cwd. Use steer for work in progress. Reconcile side effects before retrying.",
    ],
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      checkParams(SubagentParamsSchema, params);
      if (params.background && (ctx.mode === "print" || ctx.mode === "json")) {
        throw new Error("Background work requires a live TUI or RPC session. Omit background for blocking delegation. No child started.");
      }
      const options = resolveLaunch(params, pi.getActiveTools(), ctx);
      const started = manager.start(options, signal, {
        parentRegistry: ctx.modelRegistry,
        onProgress: onUpdate ? child => onUpdate(toolResult([child], summaryLine(child))) : undefined,
        onQuiet: child => {
          if (ctx.hasUI) ctx.ui.notify(stripTerminalControls(
            `${summaryLine(child)}\nInspect with /subagents ${child.id} or cancel with /subagents stop ${child.id}.`,
          ), "warning");
        },
      });
      if (options.background) {
        const label = started.snapshot.label ? ` (${started.snapshot.label})` : "";
        return toolResult([started.snapshot], `Started child ${started.handle}${label} in the background. Its report will be delivered here when it finishes.`);
      }
      const result = await started.done;
      return toolResult([result], reportText(result));
    },
    renderCall: renderChildCall,
    renderResult: (result, options, _theme, context) => renderDelegation(manager, result, options, context),
  });

  pi.registerTool({
    name: "subagent_control",
    label: "Subagent control",
    description: "Control subagents: status lists runs or reads one report, models lists available models and thinking levels, steer corrects a running child, stop cancels one. This tool never starts work.",
    parameters: ControlParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    promptSnippet: "List models, inspect reports, steer or stop a child.",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      checkParams(ControlParamsSchema, params);
      validateControl(params);
      if (params.action === "models") return toolResult([], modelsText(ctx), false);
      const id = params.id?.trim();
      if (params.action === "status") {
        if (id) {
          const result = manager.inspect(id);
          return toolResult([result], reportText(result), false);
        }
        const rows = manager.list();
        return toolResult(rows, statusText(rows), false);
      }
      if (params.action === "stop") {
        const result = await manager.stop(id!);
        return toolResult([result], reportText(result), false);
      }
      const { result, disposition } = await manager.steer(id!, params.message!, signal);
      return toolResult([result], `Steering ${disposition} for ${result.id}.`, false);
    },
    renderCall: renderChildCall,
    renderResult: renderChildResult,
  });

  pi.registerCommand("subagents", {
    description: "List children, inspect a report by handle, clear finished entries, or stop a child",
    async handler(args, ctx) {
      const [action = "", id, extra] = args.trim().split(/\s+/);
      const notify = (text: string) => ctx.ui.notify(stripTerminalControls(text), "info");
      if (action === "clear" && !id) {
        const removed = manager.pruneFinished();
        ctx.ui.notify(`Cleared ${removed} finished child${removed === 1 ? "" : "ren"}.`, "info");
        return;
      }
      const inspect = /^sa-\d+$/.test(action) && !id;
      if (inspect || (action === "stop" && id && !extra)) {
        try {
          if (id) {
            const result = await manager.stop(id);
            notify(reportText(result));
          } else {
            const result = manager.inspect(action);
            const rows = toolRows(manager.steps(action), result.interruptedAt ?? result.finishedAt);
            notify([reportText(result), ...rows].join("\n"));
          }
        } catch (error) {
          ctx.ui.notify(stripTerminalControls(error instanceof Error ? error.message : String(error)), "error");
        }
        return;
      }
      if (action !== "") {
        notify("Usage: /subagents [<id> | clear | stop <id>]");
        return;
      }
      const results = manager.list();
      const running = results.filter((result) => result.status === "running").length;
      const header = results.length ? `${results.length} retained · ${running} running\n` : "";
      notify(header + statusText(results));
    },
  });
}

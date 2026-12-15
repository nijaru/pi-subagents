/** Extension entry point: two tools, background report delivery, the /subagents command, and rendering. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Check, Errors } from "typebox/value";
import { boundedError, reportText, statusText, summaryLine } from "./format.ts";
import { isChildProcess } from "./launch.ts";
import { SubagentManager } from "./manager.ts";
import {
  ControlParamsSchema, SubagentParamsSchema, resolveLaunch, validateControl,
} from "./params.ts";
import { renderChildCall, renderChildNotice, renderChildResult, stripTerminalControls } from "./render.ts";
import { failed, type ChildResult } from "./types.ts";

function checkParams(schema: typeof SubagentParamsSchema | typeof ControlParamsSchema, params: unknown): void {
  if (isChildProcess()) throw new Error("Children are leaves; nested subagent calls are not supported.");
  if (Check(schema, params)) return;
  const error = Errors(schema, params)[0]!;
  throw new Error(`Invalid subagent parameters: ${error.instancePath || "/"} ${error.message}`);
}

function toolResult(results: ChildResult[], text: string, isError = results.some(failed)) {
  return {
    content: [{ type: "text" as const, text }],
    details: { results },
    isError,
  };
}

function recordUsage(pi: ExtensionAPI, result: ChildResult): void {
  if (!("appendUsage" in pi) || typeof pi.appendUsage !== "function") return;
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
  const manager = new SubagentManager({
    onBackgroundResults: (batch) => pi.sendMessage(notice(batch), { triggerTurn: true, deliverAs: "followUp" }),
    onUsage: (result) => recordUsage(pi, result),
  });

  pi.registerMessageRenderer("subagent-result", renderChildNotice);
  pi.on("session_tree", () => { manager.disarmBackground(); });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome === "aborted" || ctx.signal?.aborted) manager.disarmBackground();
  });
  pi.on("agent_before_settle", (event, ctx) => {
    // A normal turn error may still be retried by Pi. Only final failures disarm.
    if (event.outcome === "error" || event.outcome === "aborted" || ctx.signal?.aborted) manager.disarmBackground();
  });
  pi.on("agent_settled", (event) => {
    if (event.aborted) manager.disarmBackground();
  });
  pi.on("session_shutdown", () => manager.close());

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a self-contained task to a fresh Pi child in its own context. By default this tool blocks until the child finishes and returns its final report. Set background=true to return a handle immediately and have the report delivered into this conversation when the child finishes. Children cannot delegate.",
    parameters: SubagentParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "parallel",
    promptSnippet: "Delegate a fresh child: blocking by default, or background=true with a completion report.",
    promptGuidelines: [
      "Delegate independent work with a concrete scope, evidence, constraints, and expected checks. Verify results yourself. Keep tightly coupled work local.",
      "For parallel work, emit up to four blocking calls in one turn. Give concurrent writers separate worktrees. Defaults are read-only; request write or custom tools explicitly.",
      "Use background=true only when you have other work and a live session. Do not poll or duplicate the work. Use blocking calls in print/JSON mode.",
      "Use persist=true if you may need a follow-up. subagent_control send steers running work or resumes a saved child. Check status and reconcile side effects before retrying interrupted work.",
    ],
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      checkParams(SubagentParamsSchema, params);
      const options = resolveLaunch(params, pi.getActiveTools(), ctx);
      const started = manager.start(options, signal, onUpdate
        ? (child) => onUpdate(toolResult([child], summaryLine(child)))
        : undefined);
      if (options.background) {
        const label = options.label ? ` (${options.label})` : "";
        return toolResult([started.snapshot], `Started child ${started.handle}${label} in the background. Its report will be delivered here when it finishes.`);
      }
      const result = await manager.join(started.handle, signal);
      return toolResult([result], reportText(result));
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
    async execute(_toolCallId, params, signal) {
      checkParams(ControlParamsSchema, params);
      validateControl(params);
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
      if (sent.previous) return toolResult([sent.result, sent.previous], `${text}\nPrevious run:\n${reportText(sent.previous)}`, false);
      return toolResult([sent.result], text, false);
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
        ctx.ui.notify(`Cleared ${removed} finished child${removed === 1 ? "" : "es"}.`, "info");
        return;
      }
      const inspect = /^sa-\d+$/.test(action) && !id;
      if (inspect || (action === "stop" && id && !extra)) {
        try {
          if (id) {
            const result = await manager.stop(id);
            notify(`${summaryLine(result)}\n${boundedError(result.error) ?? ""}`.trim());
          } else {
            notify(reportText(manager.status(action)[0]!));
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
      const results = manager.status();
      const running = results.filter((result) => result.status === "running").length;
      const header = results.length ? `${results.length} retained · ${running} running\n` : "";
      notify(header + statusText(results));
    },
  });
}

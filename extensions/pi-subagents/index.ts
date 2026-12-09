/** Extension entry point: tool/argument registration, parent session lifecycle hooks, command dispatch, the /subagents command, and rendering. */
import * as path from "node:path";
import { canonicalSession } from "./launch.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { childProfile } from "./launch-profile.ts";
import { Check, Errors } from "typebox/value";
import { SessionChildren } from "./children.ts";
import { RpcChildSupervisor } from "./supervisor.ts";
import { SubagentParamsSchema, excludedChildTools, resolveCwd, selectTools, validateCommand } from "./params.ts";
import { DEFAULT_WAIT_MS, foregroundBudgetMs, isChildProcess } from "./limits.ts";
import { truncateOutput } from "./bounds.ts";
import { childResponse as answer } from "./response.ts";
import { isRunning } from "./types.ts";
import { SubagentDetailsSchema } from "./result-schema.ts";
import type { ChildResult } from "./types.ts";
import { childListText, renderChildCall, renderChildResult, renderChildNotice } from "./render.ts";
import { CompletionDelivery } from "./delivery.ts";
import { childStatus as summary, childStatuses, childReports, formatElapsed, waitCall } from "./reports.ts";

export { SubagentParamsSchema } from "./params.ts";
export type { SubagentParams } from "./params.ts";
export type { ChildResult, ChildActivity, SubagentDetails, AgentOutcome, ChildState, UsageSummary } from "./types.ts";
export { MAX_CONCURRENCY } from "./limits.ts";

function presented(value: ReturnType<typeof answer>) {
  return { value, delivered: value.details.results };
}

function outcome(command: "run" | "wait", results: ChildResult[]) {
  const waitExpired = command === "wait" ? results.every(isRunning) : undefined;
  const remaining = command === "wait" ? results.filter(isRunning).length : 0;
  const preamble = remaining > 0
    ? `${waitExpired ? "Wait budget expired; children continue." : "Returned ready reports; remaining children continue."} Wait again only on remaining ids when their results block progress.\n\n`
    : "";
  // The model authored run prompts; keep them only where the call lacks them.
  return answer(command, results, (view) => preamble + childReports(view, { includePrompt: command !== "run" }), waitExpired);
}

export default function (pi: ExtensionAPI) {
  pi.registerMessageRenderer("subagent-ready", renderChildNotice);
  // Pi loads a fresh extension instance on session replacement and reload.
  const children = new SessionChildren(new RpcChildSupervisor(), () => delivery.changed());
  const delivery = new CompletionDelivery(children, (message) => pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" }));
  pi.on("session_shutdown", () => { delivery.close(); return children.close(); });
  pi.on("session_start", (_event, ctx) => delivery.bind(ctx));
  pi.on("before_agent_start", (_event, ctx) => delivery.started(ctx));
  pi.on("turn_end", (event, ctx) => delivery.boundary(event, ctx));
  pi.on("agent_before_settle", (event, ctx) => delivery.boundary(event, ctx));
  pi.on("agent_settled", (event, ctx) => delivery.settled(ctx, event.aborted));
  pi.on("session_tree", () => { children.disarm(); });
  pi.on("session_compact", () => delivery.changed());
  pi.on("session_compact_failed", (event) => {
    if (event.aborted) children.disarm();
    else delivery.changed();
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a self-contained task to a fresh Pi child with no parent conversation history. Use command=spawn to start in the background and return a handle immediately, or command=run to start and wait briefly. Use wait to collect reports, status to list or inspect children, steer to queue a correction, and stop to cancel. Background completions can wake a live parent once. Children cannot outlive the parent session or delegate.",
    parameters: SubagentParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    outputSchema: SubagentDetailsSchema,
    executionMode: "parallel",
    promptSnippet: "Delegate to a fresh child: spawn in the background, run and join briefly, or wait for reports.",
    promptGuidelines: [
      "With subagent, prefer direct work for routine or tightly coupled tasks. Give each child its own evidence, scope, constraints, deliverable, and checks. Label parallel tasks for recognition; use handles for control. Integrate and verify results yourself.",
      "With subagent, start independent work with spawn before waiting. Keep working without polling. Call wait with ids when blocked on results or when a completion notice arrives. A join expiry leaves the child running; do not relaunch it.",
      'If you lose a child handle after compaction or miss a completion notice, call subagent with {"command":"status"} to recover handles and find unread reports. Compaction does not stop children.',
      "Subagent uses built-in read tools by default. Request write tools only when needed and give concurrent writers separate worktrees. A tool allowlist is not a sandbox.",
      "Cancelling subagent wait leaves children running; stop cancels them. Before retrying a failed or interrupted subagent task, inspect state.outcome and cleanup.status and reconcile possible side effects.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!Check(SubagentParamsSchema, params)) {
        const error = Errors(SubagentParamsSchema, params)[0]!;
        throw new Error(`Invalid subagent parameters: ${error.instancePath || "/"} ${error.message} (${truncateOutput(JSON.stringify(error.params), 512)}).`);
      }
      validateCommand(params);
      if (isChildProcess()) throw new Error("Children are leaves; nested subagent calls are not supported.");
      const owner = children;
      delivery.bind(ctx);
      if (params.command === "status") {
        const results = params.id ? [owner.get(params.id)] : owner.list();
        return answer("status", results, childStatuses);
      }
      if (params.command === "stop") {
        return owner.stop(params.id, (results) => presented(answer("stop", results, childReports)));
      }
      if (params.command === "steer") {
        const result = await owner.steer(params.id, params.message, signal);
        return answer("steer", [result], ([view]) => view!.state.status === "terminal"
          ? `${view!.handle ?? view!.id} already finished; collect its report with ${waitCall([view!.handle ?? view!.id])}.`
          : `Steering queued for ${view!.handle ?? view!.id}.`);
      }
      if (params.command === "wait") {
        return owner.wait(params.ids, params.timeoutMs ?? DEFAULT_WAIT_MS, (results) => presented(outcome("wait", results)), signal);
      }
      if (signal?.aborted) throw new Error("Child launch cancelled.");
      const activeTools = pi.getActiveTools();
      const callableTools = ctx.tools.map((tool) => tool.name);
      const tools = selectTools(params.tools, activeTools, callableTools);
      const { configured } = childProfile({ tools, fullConfig: params.fullConfig, trustProject: params.trustProject });
      const excludeTools = configured ? excludedChildTools(tools, [...new Set([...activeTools, ...callableTools, ...pi.getAllTools().map((tool) => tool.name)])]) : undefined;
      const resumeParam = params.resume?.trim();
      const retained = resumeParam !== undefined && /^sa-\d+$/.test(resumeParam) ? owner.resumeTarget(resumeParam) : undefined;
      const cwd = resolveCwd(ctx.cwd || process.cwd(), params.cwd ?? retained?.cwd);
      const resume = retained?.sessionFile ?? (resumeParam === undefined ? undefined : path.resolve(ctx.cwd, resumeParam));
      const parentSession = ctx.sessionManager.getSessionFile();
      if (resume && parentSession && canonicalSession(resume) === canonicalSession(parentSession)) {
        throw new Error("Cannot resume the active parent session as a child.");
      }
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const model = params.model?.trim() ?? parentModel;
      if (params.thinking !== undefined && model) {
        const separator = model.indexOf("/");
        const known = model === parentModel ? ctx.model : ctx.modelRegistry.find(model.slice(0, separator), model.slice(separator + 1));
        if (known) {
          const levels = getSupportedThinkingLevels(known);
          if (!levels.includes(params.thinking)) throw new Error(`Child model ${model} does not support thinking ${params.thinking}; supported: ${levels.join(", ")}.`);
        }
      }
      // A different model uses its own Pi defaults, not a potentially expensive or unsupported parent effort.
      const thinking = params.thinking ?? (model === parentModel ? ctx.thinkingLevel : undefined);
      const wake = params.wake !== false;
      const completion = wake ? "A completion notice can resume this live session once." : "Automatic continuation is disabled; collect the report manually.";
      const run = owner.start({
        prompt: params.prompt, label: params.label?.trim(), tools, cwd, wake,
        model, thinking, strictThinking: params.thinking !== undefined,
        executionTimeoutMs: params.executionTimeoutMs,
        startupTimeoutMs: params.startupTimeoutMs,
        persist: params.persist,
        resume,
        trustProject: params.trustProject,
        fullConfig: params.fullConfig,
        excludeTools,
      });
      if (params.command === "spawn") {
        return answer("spawn", [run], ([view]) => `Started child ${view!.handle}${view!.label ? ` (${view!.label})` : ""} in the background. ${completion} Continue independent work; to collect its report, call ${waitCall([view!.handle ?? view!.id])}.${view!.sessionFile ? `\nSession: ${view!.sessionFile}` : ""}`);
      }
      const budget = params.joinTimeoutMs ?? foregroundBudgetMs();
      return owner.join(run.id, budget, (results) => presented(isRunning(results[0]!)
        ? answer("run", results, ([view]) => `${summary(view!)}\nStill running after ${formatElapsed(budget)}; it continues in the background. ${completion} To collect its report, call ${waitCall([view!.handle ?? view!.id])}.`)
        : outcome("run", results)), signal);
    },
    renderCall: renderChildCall,
    renderResult: renderChildResult,
  });

  pi.registerCommand("subagents", {
    description: "List children, clear read handles, or disarm completion wakes",
    async handler(args, ctx) {
      const [action = "", id, ...extra] = args.trim().toLowerCase().split(/\s+/);
      if (action === "disarm" && extra.length === 0) {
        try {
          const count = children.disarm(id);
          ctx.ui.notify(`Disarmed ${count} child wake${count === 1 ? "" : "s"}. Children keep running.`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }
      if (action === "clear" && id === undefined) {
        const removed = children.pruneCollected();
        ctx.ui.notify(`Cleared ${removed} read child handle${removed === 1 ? "" : "s"}.`, "info");
        return;
      }
      if (action !== "") {
        ctx.ui.notify("Usage: /subagents [clear | disarm [id]]", "info");
        return;
      }
      const results = children.list();
      const unread = results.filter((result) => result.unread).length;
      const header = results.length === 0 ? "No retained child agents." : `${results.length} retained${unread ? ` · ${unread} unread` : ""}`;
      ctx.ui.notify(`${header}\n${childListText(results)}`.trim(), "info");
    },
  });
}

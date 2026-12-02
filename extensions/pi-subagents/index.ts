import * as path from "node:path";
import { canonicalSession } from "./launch.ts";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { childProfile } from "./launch-profile.ts";
import { needsWriteWorktree } from "./worktree.ts";
import { Check, Errors } from "typebox/value";
import { SessionChildren } from "./children.ts";
import { RpcChildSupervisor } from "./supervisor.ts";
import { SubagentParamsSchema, excludedChildTools, resolveCwd, selectTools, validateCommand } from "./params.ts";
import { DEFAULT_WAIT_MS, foregroundBudgetMs, isChildProcess } from "./limits.ts";
import { truncateOutput } from "./bounds.ts";
import { childResponse as answer } from "./response.ts";
import { isRunning } from "./types.ts";
import { SubagentDetailsSchema } from "./result-schema.ts";
import type { ChildResult, SubagentDetails } from "./types.ts";
import { childListText, renderChildCall, renderChildResult, renderChildNotice } from "./render.ts";
import { CompletionDelivery } from "./delivery.ts";
import { childStatus as summary, childStatuses, childReports, formatElapsed } from "./reports.ts";

export { SubagentParamsSchema } from "./params.ts";
export type { SubagentParams } from "./params.ts";
export type { ChildResult, ChildActivity, SubagentDetails, AgentOutcome, ChildState, UsageSummary } from "./types.ts";
export { MAX_CONCURRENCY } from "./limits.ts";

function outcome(command: "run" | "wait", results: ChildResult[]): AgentToolResult<SubagentDetails> {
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
    description: "Delegate a self-contained task to a fresh Pi child. Spawn returns a handle immediately; run joins briefly. Wait retrieves reports, status inspects, stop cancels. Uses built-in read tools by default; request mutation or custom tools explicitly. Uncollected results can wake the parent. Children are leaves.",
    parameters: SubagentParamsSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    outputSchema: SubagentDetailsSchema,
    executionMode: "parallel",
    promptSnippet: "Use run for a fresh-context result or spawn for independent work alongside useful local work.",
    promptGuidelines: [
      "Give subagent tasks relevant evidence, scope, constraints, expected output and checks. Prefer direct work for routine or tightly coupled tasks; the parent owns integration and verification. Use short labels to distinguish parallel tasks; control children by handles, not labels.",
      "Request bash/edit/write only when needed. Prepare a separate Git worktree and pass its cwd for those tools. For read-only work in the current checkout use read/grep/find/ls. Tool allowlists and worktree ownership are not sandboxes.",
      "Spawn independent subagent tasks before waiting. An uncollected completion resumes a live parent once by default, so let it finish rather than polling. Use wait when its result blocks immediate work and to retrieve reports after a notice. Do not relaunch when a join expires.",
      "Cancelling wait leaves children running; stop cancels them. Use persist:true only if the task needs a saved conversation for recovery.",
      "Startup, execution and join budgets are separate. A failed or timed-out mutating run may already have changed files. Check state.outcome and cleanup.status before deciding whether to retry.",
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
        const result = await owner.stop(params.id);
        return answer("stop", [result], childReports);
      }
      if (params.command === "steer") {
        const result = await owner.steer(params.id, params.message, signal);
        return answer("steer", [result], ([view]) => `Steering queued for ${view!.handle ?? view!.id}.`);
      }
      if (params.command === "wait") {
        const results = await owner.wait(params.ids, params.timeoutMs ?? DEFAULT_WAIT_MS, signal);
        return outcome("wait", results);
      }
      if (signal?.aborted) throw new Error("Child launch cancelled.");
      const activeTools = pi.getActiveTools();
      const callableTools = ctx.tools.map((tool) => tool.name);
      const tools = selectTools(params.tools, activeTools, callableTools);
      const { configured } = childProfile({ tools, fullConfig: params.fullConfig, trustProject: params.trustProject });
      const excludeTools = configured ? excludedChildTools(tools, [...new Set([...activeTools, ...callableTools, ...pi.getAllTools().map((tool) => tool.name)])]) : undefined;
      const retained = params.resume !== undefined && /^sa-\d+$/.test(params.resume) ? owner.resumeTarget(params.resume) : undefined;
      const parentCwd = ctx.cwd || process.cwd();
      const childCwd = params.cwd ?? retained?.cwd;
      const writes = needsWriteWorktree(tools);
      if (writes && childCwd === undefined) throw new Error("Children using bash, edit, or write require cwd in a separate Git worktree. Prepare a worktree, or use built-in read tools.");
      const cwd = resolveCwd(parentCwd, childCwd);
      const resume = retained?.sessionFile ?? (params.resume === undefined ? undefined : path.resolve(ctx.cwd, params.resume));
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
      const completion = wake ? "An unread completion can resume this live session once." : "Automatic continuation is disabled; collect the report with wait.";
      const run = owner.start({
        prompt: params.prompt, label: params.label?.trim(), tools, cwd, wake,
        writeParentCwd: writes ? parentCwd : undefined,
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
        return answer("spawn", [run], ([view]) => `Started child ${view!.handle}${view!.label ? ` (${view!.label})` : ""}. ${completion} Continue non-overlapping work, or use wait if the result blocks immediate progress.${view!.sessionFile ? `\nSession: ${view!.sessionFile}` : ""}`);
      }
      const budget = params.joinTimeoutMs ?? foregroundBudgetMs();
      const result = await owner.join(run.id, budget, signal);
      if (isRunning(result)) {
        return answer("run", [result], ([view]) => `${summary(view!)}\nStill running after ${formatElapsed(budget)}; it continues as background work. ${completion} Use wait if the result blocks immediate progress.`);
      }
      return outcome("run", [result]);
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
      const unread = children.unreadCount();
      const header = results.length === 0 ? "No retained child agents." : `${results.length} retained${unread ? ` · ${unread} unread` : ""}`;
      ctx.ui.notify(`${header}\n${childListText(results)}`.trim(), "info");
    },
  });
}

# pi-subagents

Pi delegation through the public in-process SDK. Only `subagent` starts a run (fresh, fork or resume; blocking or background). `subagent_control` lists models, inspects runs, steers or stops without launching work.

## Stack and checks

TypeScript, Bun. Pi loads the extension directly; no build step.

```bash
bun run check
```

Use deterministic session doubles for lifecycle tests and real `createAgentSession` sessions against a local mock Chat Completions endpoint for integration. No live model calls. Update `README.md` and `skills/pi-subagents/SKILL.md` alongside changes to tools, status values, limits or behavior.

Release through the manual `publish` workflow, never from a working tree. Verify the packed artifact with `npm pack`, extract it, and run a real delegation before dispatching. Stay on `0.0.x`; bump only the patch component on an authorized release. Document breaking changes in the README migration section. A stability milestone needs an explicit user decision.

## Ownership and contracts

Sources live in `extensions/pi-subagents/`. Read each module header before editing that file. Use public Pi APIs only.

- `runtime.ts` owns the shared model runtime, parent provider synchronization, workspace resources and SDK session creation. Cache discovery by cwd, configuration and trust. Never share live extension bindings or leak a fork's prompt to another session. Skip extensions and MCP for built-ins and reasoning only. Exclude delegation extensions and both delegation tools; children are leaves. Verify the selected model and effort. Dispose owned resources, not an injected model runtime.
- `child.ts` owns one SDK session from creation through subscription, prompt, steering, abort and disposal. Launch in a microtask after registration. Wake steering waiters on readiness or termination. Cancellation can precede `agent_start`; abort again if necessary. Resolve `done` only after unsubscribing and disposing.
- `manager.ts` owns admission through disposal (4 active), 32 finished reports, in-memory `SessionManager` ownership and pending delivery. Evict pending alongside finished. List summaries; inspect one full report. A handle identifies one run forever. Transfer the conversation synchronously to a new handle before resume; restore the prior retained tip on pre-prompt failure. Carry settings, not a separate copy of the task prompt. Never persist child sessions.
- `params.ts` owns structural TypeBox schemas, runtime validation, tool eligibility and launch defaults. Fresh gets `read`, `grep`, `find`, `ls`; fork inherits active non-delegation tools. Explicit lists replace defaults, including `[]`. Snapshot the branch and system prompt and pair outstanding calls with synthetic results only in the copy. Resume accepts label, model, effort and tool overrides, never fork or cwd. Don't inherit effort from an absent parent model.
- `events.ts` reduces SDK events to answer, status, usage, message model and content-free activity. No timers or resources. Bound streaming deltas (2 MiB, 1024 blocks) and earlier completed answers across steering (2 MiB). Exclude tool narration. Only a final assistant answer establishes success. Distinguish `failed`, `cancelled` and `incomplete` (output limit) from `completed`. Never relaunch or replay automatically.
- `format.ts` owns the bounded text view: summaries, reports, models, UTF-8-safe truncation, 8 KiB errors and 40 KiB inline answers. Spill larger answers to an exclusive user-scoped temp file. Name the file in the preview or diagnose spill failure.
- `index.ts` binds Pi tools, progress, delivery, usage and `/subagents`. Preserve other extensions' boundary entries. On shutdown, close the manager and join children before disposing the runtime. Append aggregate usage once via `pi.appendUsage` with `kind: "subagent"` when available, even when shutdown suppresses reports. Never duplicate it in tool-result usage.
- `render.ts` formats the budgeted result/details for the TUI. Strip terminal controls; don't select another excerpt or introduce a second report schema.

## Delivery

Block by default. Parallel Pi tool calls coordinate independent results. Reject background work on print/JSON hosts before launch. Deliver pending reports as custom messages at successful `turn_end` or `agent_before_settle` boundaries. Only an idle parent needs `pi.sendMessage` with `triggerTurn`. Requeue on delivery failure without a retry loop. No polling, inbox, wait tool or exposed timeouts.

Parent abort, terminal failure or tree navigation cancels active background runs and clears pending reports. A retryable turn error does neither. Explicit stop claims the report without a duplicate notification. Cancellation doesn't roll back edits. Tool selection isn't a sandbox; children share the process environment.

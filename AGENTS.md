# pi-subagents

Pi extension for task-first delegation to fresh child Pi processes over the public RPC protocol. Two tools: `subagent` (blocking by default, optional background) and `subagent_control` (`status`, `send`, `stop`).

## Stack and checks

TypeScript, Bun. Pi loads the extension directly; no build step.

```bash
bun run check
```

Tests use deterministic fake RPC children plus real Pi parent/child processes against local mock Chat Completions endpoints — no live model calls. Keep `README.md` and `skills/pi-subagents/SKILL.md` in sync with behavior changes in the same change. Release through the manual `publish` workflow, never from a working tree. Verify the packed artifact with `npm pack`, extract it, and run a real delegation before dispatching.

## Versioning

Stay on `0.0.x`; bump only the patch component on an authorized release, and put breaking changes in the README migration section. A stability milestone needs an explicit user decision. Never rely on a `0.0.x` range to warn about a break.

## Ownership and contracts

Sources live in `extensions/pi-subagents/`; each module header states its role — read it before editing that file. Load-bearing boundaries:

- `manager.ts` owns the session registry (4 active, 32 retained), admission through cleanup, joins, control, and batched delivery. A record is running or finished. Only a finished handle can resume its own saved file. Pending reports belong to executions, not handles: stop claims one, and resume returns any pending previous report with the new handle.
- `child.ts` is the sole owner of one child process and its RPC state: launch, event reduction, readiness, steering, cancellation, cleanup, and final result. The registry installs each run before its launch microtask. The run’s `done` promise resolves only after process cleanup. There is no exposed timeout parameter; one internal 30-second `get_state` handshake verifies the effective model/thinking before the unbounded prompt request, and reports a sessionFile only when it exists and cleanup was confirmed. Check the POSIX group even after leader exit, escalate signals, and destroy streams.
- `rpc.ts` owns bounded JSONL framing over an already-owned process: 16 MiB line cap, unused `agent_end` history skipped before parsing, pending request cap, and a bounded stderr diagnostic. It must not parse unbounded records.
- `launch.ts` owns CLI arguments, lean vs configured profile, canonical session paths, session workspace checks, child environment (parent session identity removed, leaf depth set, tool allowlist carried), and session creation. No lock files.
- `params.ts` owns structural TypeBox schemas, runtime validation, and resolving the parent's model, effort, tools and cwd into launch options once. `childProfile` selects `--no-extensions --no-mcp` only for built-in read-only/reasoning tasks.
- `guard.ts` loads only in configured children, confirms requested active tools once via RPC status before `get_state` returns, and blocks direct or nested `tool_call` events outside the requested allowlist. It is the boundary for configured nested tools; `--exclude-tools` also excludes delegation tools and unselected MCP reach. Explicit tools are not a sandbox.
- `events.ts` is a pure bounded reduction of child RPC events into final answer, status, usage, message provider/model, and content-free activity. It owns no resources or timers and bounds streaming deltas (2 MiB, 1024 blocks). Retain completed answers across steering (2 MiB for earlier answers), excluding tool-use narration. Only the final assistant response can establish success.
- `format.ts` is the single bounded text view: UTF-8-safe truncation, 40 KiB inline output cap, spill to a file for larger output, bounded error/stderr, and report/status formatting.
- `index.ts` registers tools, validates arguments, forwards content-free foreground transitions via Pi’s `onUpdate`, disarms delivery on parent abort, terminal failure or tree navigation, calls `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`, records subagent usage via `pi.appendUsage` when available, and owns the `/subagents` command.
- `render.ts` only formats the budgeted result/details for the TUI; no independent excerpt selection.

Contracts that must hold:

- **Blocking by default, push for background.** `subagent` without `background` blocks until the child finishes and returns the report; parallel tool calls in one assistant message are the fork-join primitive. `background: true` returns a handle and delivers the report directly as a `subagent-result` custom message when finished. Do not reintroduce `wait`, join timers, unread inboxes, notices-without-reports, wake/disarm state, or exposed timeout budgets.
- **Children are leaves.** Reject nested `subagent`/`subagent_control` calls via `PI_SUBAGENT_DEPTH` and exclude both tools from child profiles. Parent session-identity variables are removed from the child environment; ordinary environment inherits credentials/config.
- **Truthful outcomes.** Preserve `completed`, `failed`, `cancelled`, and `incomplete` (model output limit). Never report partial or failed output as completed; include bounded stderr/error context. No automatic retries, relaunches, budget extensions, or replay.
- **No orphan claims.** Cleanup closes child RPC stdin (letting Pi's RPC runtime abort and dispose its hooks), waits briefly, then escalates through `SIGTERM` and `SIGKILL` for surviving POSIX group members (`taskkill /t /f` on Windows). Do not reintroduce watchdog scripts, descendant scraping, permanent session lock files, or cleanup-unconfirmed admission accounts. Parent shutdown cancels children before returning; background reports are suppressed after shutdown starts. Warn and disable resume if cleanup is unconfirmed. Print/JSON parents do not stay alive for background children.
- **Bounded views.** Output/errors/stderr are bounded once in `format.ts`; large output spills to a user-scoped exclusive temp file and the inline preview names it. Preserve whole session paths. Do not add binary-search batch budget packing or a second report schema.
- **Pi public API only.** Spawn the real `pi --mode rpc` CLI; no SDK bootstrap, hidden fd protocol, or private Pi module imports. Startup uses the requested CLI flags; no readiness probe extension. Only configured children load the guard extension.
- **Usage.** Child usage is aggregated per run and appended to the parent session ledger via `pi.appendUsage` (`kind: "subagent"`) when available (Pi 1.8+). Do not copy usage into tool-result usage.

Keep `README.md` and `skills/pi-subagents/SKILL.md` aligned with tool names, parameters, status values, limits, and migration notes in the same change.

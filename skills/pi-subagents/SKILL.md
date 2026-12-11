---
name: pi-subagents
description: Use when delegating a self-contained task to a fresh Pi child over RPC, choosing foreground versus background execution, steering a running child, or continuing a saved child session. Not for persistent agent teams or workflow graphs.
---

# Pi Subagents

Requires Pi 1.3.0+ from a Node/npm installation with the `pi` CLI and Node 22.19+. Delegate when independent execution or context separation outweighs the handoff cost. Keep routine or tightly coupled work local; the parent owns integration and verification.

## Normal workflow

1. Give each child a concrete task with evidence, scope, constraints, expected output, and checks. Fresh children do not receive parent conversation history; their own Pi configuration, skills, and applicable AGENTS.md files still load.
2. Use **run** to start and briefly join a child when you need its result next. Use **spawn** to start a background child and immediately get its handle. Spawn independent tasks before waiting. Optional `label` gives each task a short name (at most 80 characters, one line); use returned handles for control, not labels.
3. Use **wait** with `ids` containing handles (`sa-4821`) when results block progress. It wakes when any selected child finishes, returns ready reports, and identifies remaining children. Wait again only on remaining handles; do not poll or duplicate running work.
4. Inspect reports and changes, integrate, and verify in the parent.

```json
{"command":"spawn","label":"retry investigation","prompt":"Investigate the retry failure in src/client.ts. Report concrete regressions with file/line and evidence. Do not edit files.","tools":["read"]}
{"command":"wait","ids":["sa-4821"]}
```

**Advanced: `steer`.** Queue an instruction after the running child's current assistant turn and tool calls. During startup it joins readiness. It cannot interrupt a model request or tool batch; acceptance is not proof of delivery. Cancelling steering stops waiting, not the child, and cannot recall an instruction already sent. A missing or cancelled acknowledgment has unknown acceptance; do not resend automatically. Successful output retains completed answers newest-first, excluding tool-use narration. `[Earlier completed answer]` separates older answers. Give corrections precedence, but do not assume a follow-up restates all prior findings. The newest answer gets the first share of the bounded report; failed/interrupted history stays chronological.

**status** inspects one handle or lists retained children without collecting reports. **stop** cancels a child and joins cleanup; safe to repeat. `status`, `wait`, `stop`, and `steer` also accept full UUIDs.

An unread completion can continue the live parent once, including after it goes idle. Use `wait` after the handle notice to retrieve the report; the notice does not collect it. Wait immediately only when the result blocks further work. Use `wake: false` for manual collection. `/subagents disarm [id]` revokes pending wakes without stopping children. Parent aborts and errors that end the run also disarm them; successfully retried errors do not. Compaction does not stop children or discard reports. If a handle or notice is lost, call `subagent` with `{"command":"status"}` to find the child and its unread report. Collect required reports before ending a one-shot session; background work cannot outlive the parent.

## Tools and write ownership

Omitted `tools` selects active built-in `read`, `grep`, `find`, and `ls`. Request mutation or custom tools explicitly; `tools: []` is reasoning-only. Built-in read-only and reasoning-only work skips ambient extensions and MCP. Mutation and custom tools enable configured mode so policy hooks still run; use `fullConfig: true` only when the child needs configured extensions or a provider they register.

Configured children verify their tools and block unselected nested calls. Selecting codemode does not grant omitted tools. Runtime-only parent tools, providers, and permissions are not inherited. Children are leaves; `subagent` cannot be delegated. Tool allowlists are not sandboxes.

Give concurrent writers separate worktrees through `cwd`, including parent-versus-child writers. Processes share the selected workspace; the extension does not arbitrate write ownership. Do not duplicate delegated work.

`model` is an exact `provider/model-id`, defaulting to the parent's model. Omitted `thinking` inherits parent effort for the same model; a different model uses its Pi defaults. Explicit unsupported effort fails before prompting. Startup sets and verifies the requested configuration; reports show effective effort.

## Continue a stopped child

Children use in-memory sessions by default. Set `persist: true` at launch when you will need a saved conversation for recovery. Results include `sessionFile`, also on failure; startup may fail before creating the file. Saved conversations may contain prompts/tool results and are not complete token traces.

Use `run` or `spawn` with a focused prompt and `resume: "sa-4821"`. This creates a new handle, defaults to the original cwd, and leaves the old report readable. It requires a stopped child with a saved session. Tools, model, effort, and trust follow normal launch rules, not the old handle's options.

After handles are cleared or the parent restarts, use `resume: "<sessionFile>"` with the original `cwd`. Relative paths resolve against the parent cwd. The active parent session and mismatched workspaces are rejected. Do not combine `persist` with `resume`.

Persisted sessions have exclusive cooperative ownership through cleanup. Ordinary Pi processes do not honor the lock; do not open an owned session elsewhere. A hard crash or unconfirmed cleanup can leave `<sessionFile>.subagent-lock`; verify the old child has stopped before removing it. Locks never expire automatically. `cleanup.status: "unconfirmed"` also retains an admission slot even after collection; that handle cannot be resumed, cleared, or evicted. Reconcile the process/workspace before recovery. Starting a new parent clears handle reservations, not orphaned lock files.

RPC cannot show project-trust prompts. Set `trustProject: true` for one-shot `--approve` when project resources are needed; parent trust is not inherited.

## Budgets and recovery

| Option | Default | Meaning |
| --- | --- | --- |
| `startupTimeoutMs` | 30s | Process/configuration/tool readiness; maximum 5m |
| `executionTimeoutMs` | Off | Optional task-preflight/model/tool cutoff after submission; maximum configured limit 2h |
| `joinTimeoutMs` | 60s | One `run` join; maximum 10m |
| `timeoutMs` | 5m | One `wait` join; maximum 10m |

Environment defaults: `PI_SUBAGENT_STARTUP_TIMEOUT_MS` and `PI_SUBAGENT_FOREGROUND_MS`. Execution has no extension deadline unless `executionTimeoutMs` or `PI_SUBAGENT_TIMEOUT_MS` is set; explicit arguments override the environment. Unset the execution variable for no global limit; malformed values fail before task work. Without a limit, cost and admission occupancy can continue until completion, stop, or parent shutdown. Pi/provider transport limits still apply. Join/wait expiry leaves children running and does not change execution deadlines. Never relaunch because a join expired. Cancelling `run` cancels its child and joins cleanup even beyond the join budget; cancelling `wait` leaves children running.

Failed `run`/`wait` reports are tool errors. Unconfirmed cleanup is also a tool error, even on `status`/`stop`, without changing the primary task outcome. Codemode still returns `{ command, results, waitExpired? }`: inspect each `state.outcome`, `cleanup.status`, `errorKind`, `timeoutPhase`, and `output`. If the task completed but cleanup is unconfirmed, reconcile resources; do not rerun completed work solely because the tool returned an error. Mixed waits retain successful reports; do not repeat that work. Invalid requests and cancelled waits reject. `incomplete` means a model output limit, not success. `waitExpired: true` means no selected child completed within the wait budget, not an execution timeout.

On timeout or failure, inspect retained output, timing, and saved history before choosing recovery. `deadline` records the effective phase cutoff; activity never extends it. `lastActivityAt` and live `activity`/`currentTool` distinguish model, thinking, text, tool, Pi retry, and compaction observations without exposing private payloads. Neither silence nor activity proves a stall or useful progress; deadline expiry does not establish its cause.

If RPC stdout closes before settlement, the child fails even without an execution deadline. Check the retained output and cleanup status before retrying; a partial answer does not establish completion.

Before continuing interrupted mutations, reconcile workspace/external effects. `interruption` records observed activity and tool starts without observed ends, not a complete effects ledger. A tool may apply a mutation without saving its result; missing or synthetic results do not prove failure. Resume is not rollback and never justifies blind replay. Undelivered steering queues are not saved history; inspect the conversation and reconcile effects before deciding whether an instruction needs resending.

## Limits and retention

Four admission slots, including cleanup-unconfirmed children, and 32 retained handles per parent. Wait for or stop work when admission is full; read unread reports before starting more. Only explicit `run`/`wait`/`stop` retrieval collects terminal reports. Oldest completed, collected handles may be evicted; unread reports never are. `/subagents` lists children; `/subagents clear` drops completed, collected handles, not session files.

Prompts are capped at 100 KiB; responses and details at 50 KiB each. Text and structured results share one budgeted report view with truthful `outputTruncation`; larger text requires a saved session. Budget-omitted launch metadata is absent, not an empty execution value. If batch details list `sessionFile` in `omittedFields`, inspect that child alone with `status` for its full path. Never resume from a shortened prose path. Task/steering envelopes keep leading slash commands literal.

Quit, reload, or session replacement stops all children and discards handles. Background work needs a live parent. POSIX crash guards protect runs with mutation tools, a saved session, or full configuration. Lean in-memory read-only runs skip the guard.

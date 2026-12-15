# pi-subagents

Task-first delegation for Pi. A parent session starts a fresh Pi child over the public RPC protocol in its own context, either blocking for its report or continuing while the child runs in the background.

Children run as real `pi --mode rpc` processes. By default they start without ambient extensions, MCP, or a saved conversation. A read-only research task can use built-in read tools without loading the parent's tool stack.

## Install

```bash
pi install npm:@nijaru/pi-subagents
```

Requires Pi 1.3.0+ from a Node/npm installation (with the `pi` CLI) and Node.js 22.19+. Standalone Pi binaries are not supported. Restart Pi or use `/reload`.

## Tools

### `subagent`

Starts a fresh child.

| Parameter | Purpose |
| --- | --- |
| `prompt` | Required. Self-contained task with evidence, scope, constraints, expected output, and checks. |
| `label` | Optional short name for reports and the UI (at most 80 characters, one line). |
| `background` | Default `false`: block until the child finishes and return its report. `true`: return a handle immediately and deliver the report into this conversation when the child finishes. |
| `tools` | Exact allowlist of parent-active or callable tools. Defaults to active built-in `read`, `grep`, `find`, and `ls`; `[]` is reasoning-only. |
| `model` | Exact `provider/model-id`; omitted inherits the parent model. |
| `thinking` | Reasoning effort. Omitted inherits parent effort for the same model; another model uses its own default. |
| `cwd` | Working directory, absolute or relative to the parent cwd. |
| `persist` | Save the child conversation (under `~/.pi/agent/subagents/sessions/`) so it can be continued later. Default `false`. |
| `trustProject` | Pass one-shot `--approve` so project-local child resources load. Parent trust is not inherited. |
| `fullConfig` | Load normal Pi extensions and MCP for a read-only or reasoning-only child. |

To split independent work, make up to four blocking `subagent` calls in one assistant message. Pi runs them in parallel and returns the reports together. If the next step needs their answers, prefer this over background calls.

```json
{"prompt":"Review the parser changes. Report concrete regressions with file/line and evidence. Do not edit files.","tools":["read"],"label":"parser review"}
```

```json
{"prompt":"Check tests/parser.test.ts for missing regression cases.","background":true,"label":"test coverage"}
```

Task prompts are wrapped in a `Task:` envelope before reaching RPC so a leading `/...` is read as literal text, not a child command. Steering messages use a `Steering instruction:` envelope.

### `subagent_control`

| Action | Fields | Purpose |
| --- | --- | --- |
| `status` | optional `id` | List retained children, or inspect one. Never cancels or consumes anything. |
| `send` | `id`, `message` | Running child: queue a steering instruction after its current turn and tool calls. Stopped child saved with `persist: true`: resume it in the background with the message. |
| `stop` | `id` | Cancel a running child, wait for process cleanup, and return its final report. Safe to repeat. |

Handles are short session-scoped identifiers (`sa-<n>`). Labels are display names, not control identities.

## Completion delivery

- A blocking `subagent` call shows progress through Pi’s tool updates and returns the final report. The row updates when activity changes or a model turn finishes. It shows elapsed time, the current tool, and token totals when available, without streaming the child’s conversation or tool arguments.
- A background child delivers its report directly into the parent conversation as a `subagent-result` custom message. While the parent is busy the report is queued as a follow-up; when the parent is idle it starts a new turn. Reports that finish together are batched.
- There is no wait/poll step for background children, and no unread-report inbox. Inspect retained children with `subagent_control` `status` if a report was lost or missed after compaction.
- Print/JSON parent sessions do not stay alive waiting for background children. Orderly parent quit, reload, or session replacement cancels active children.
- A child failure, cancellation, or incomplete answer still produces a report. Aborting the parent, a final parent failure, or switching tree branches suppresses pending automatic delivery without stopping the children. Use `status` to recover their results. A retryable parent error does not suppress delivery.
- `stop` returns the report instead of sending a pending notification. If `send` resumes a child before its previous report was sent, the tool returns that report alongside the new running handle.

## Tools and context

Defaults are the parent's active built-in `read`, `grep`, `find`, and `ls` tools. Request `bash`/`edit`/`write` or custom tools explicitly; `tools: []` makes a reasoning-only child.

Explicit tools must be active or callable in the parent. Built-in read-only and reasoning-only tasks run a lean child with `--no-extensions --no-mcp`. Mutation or custom tools, `fullConfig: true`, and `trustProject: true` load the ordinary configuration so write-policy hooks still run; a small guard extension confirms the requested tools are active before prompting and blocks direct or nested tool calls outside the allowlist. If a parent-only tool is missing, startup fails without submitting the task. Neither path is a sandbox. Children cannot delegate again.

Give concurrent writers separate worktrees through `cwd`, including parent-versus-child writers. Processes share the selected workspace; the extension does not arbitrate write ownership.

`model` is an exact `provider/model-id`; otherwise the parent's model is inherited. A different model uses its own Pi defaults when `thinking` is omitted. Before prompting, the child must answer one `get_state` readiness check within an internal 30-second limit, and the verified model and thinking effort must match the request; an explicit unsupported effort fails before task work. After that handshake the task prompt awaits Pi's preflight (including possible compaction) without a separate control timeout.

A fresh child starts a new conversation; the prompt must carry all context. Parent history, runtime-only tools, providers, and permission-hook state are not copied. Children inherit the parent process environment, including credentials and tool configuration; parent session-identity variables are replaced. This is ordinary subprocess inheritance, not credential filtering.

Project trust: RPC mode cannot show Pi's project-trust prompt, so project-local resources are skipped unless a saved decision applies or the call sets `trustProject: true` (one-shot `--approve`). Parent trust is not inherited.

## Continue a stopped child

Children are ephemeral by default. Set `persist: true` at launch to save the conversation; the report includes `sessionFile` only when the file exists. Saved conversations may contain prompts and tool results and are not complete token traces.

Use `subagent_control` with `{"action":"send","id":"sa-1","message":"..."}` on a stopped persisted child. This reuses its original tools, model, effort, cwd, and saved session file, and runs it in the background (the report is delivered when it finishes). A child without a saved session cannot be resumed.

Only one run may own a session file at a time in the parent session; resuming while the same handle is running queues steering instead. Do not open a child session file in another Pi process while a child may still be running.

## Reporting and failures

A report contains the child handle, optional label, status, duration, verified effective model/effort, final answer text, error text for failures, `sessionFile` when persisted and present, and `outputFile` when output was spilled.

| Status | Meaning |
| --- | --- |
| `completed` | Final assistant answer (`stop`). |
| `failed` | Startup/RPC failure, provider error, unexpected exit, or no final answer. |
| `cancelled` | Stopped, aborted, or interrupted. Partial visible output is retained. |
| `incomplete` | Model output-token limit (`length`); partial output is retained, not success. |

Reports keep completed answers from the current run in order, including answers before steering, but exclude tool-use narration from successful output. Earlier answers share a 2 MiB limit with a visible truncation marker. Only the last response determines success. Failure and cancellation reports include available partial text after any completed answers. Provider errors and diagnostics are bounded; stderr keeps its head and tail.

Usage stays on the report. Pi 1.8+ also records it in the parent session ledger when available.

Output larger than 40 KiB is written under `os.tmpdir()/pi-subagents-<uid>/<handle>-<timestamp>-<random>.md` (directory `0700`, file `0600`, exclusive create) and the inline answer is a bounded preview naming that file. This extension never retries, relaunches, extends budgets, or replays work automatically. Before continuing interrupted mutations, reconcile workspace/external state; a partial report is not rollback.

## Limits and cleanup

| Resource | Limit |
| --- | --- |
| Active children | 4 per parent session; excess starts are rejected |
| Retained children | 32; oldest finished entries are evicted first |
| Task/steering prompt | 100 KiB |
| Inline output | 40 KiB (larger spills to a file) |
| Error/stderr | 8 KiB |

On POSIX, cleanup closes RPC stdin so Pi can shut down, then checks the detached process group even if its leader already exited. Remaining processes receive `SIGTERM`, then `SIGKILL` if needed. Windows uses `taskkill /t /f` best effort. If cleanup cannot be confirmed, the report warns you and disables resume. Check for remaining work before retrying. There is no watchdog process, persistent lock file, or execution timeout parameter.

A hard parent crash normally closes the child's stdin and lets Pi shut down, but a child that is completely unresponsive or has spawned external processes can outlive it. The child is a full Pi process with inherited configuration; a child with shell access can produce effects outside the managed process group. Tool allowlists are not sandboxes.

## Commands

- `/subagents` lists retained children and shows what’s running.
- `/subagents sa-1` shows the current status or retained report for that handle without starting a model turn. Use the handle Pi returned.
- `/subagents clear` drops finished retained entries (not saved session files).
- `/subagents stop <sa-N>` cancels a child and shows its final summary.

## Development

```bash
bun install --frozen-lockfile
bun run check
```

Pi loads the TypeScript extension directly; there is no build step. Tests cover deterministic fake children plus real Pi parent/child processes against a local mock Chat Completions endpoint. No live model calls are needed.

## Release notes

`0.0.x` is pre-release: tool schema and result shape are not promised across patch releases.

### Unreleased

- Two tools (`subagent`, `subagent_control`) replace the six-command `subagent` job-queue API.
- Removed exposed budgets (`startupTimeoutMs`, `executionTimeoutMs`, `joinTimeoutMs`, `wait` `timeoutMs`) and their environment variables.
- Removed `wait`, `wake`, `steer` command, `resume` launch parameter, unread-report inbox, notices-without-reports, session lock files, death watchdog, tool readiness probe, and rich activity/interruption/deadline/cleanup metadata.
- Kept one internal startup readiness handshake (`get_state`, 30s) that verifies and reports the effective model/effort; stopped or unpersisted children no longer advertise a missing session file; streaming buffers are bounded at 2 MiB / 1024 blocks; large-output spill files use a user-scoped exclusive temp path; stopped background children and abandoned session-tree branches disarm duplicate delivery.
- Blocking `subagent` calls run until the child finishes; parallel tool calls in one turn provide fork-join. Background children deliver their report directly as a conversation message.
- Reports are flat: `id`, `label?`, `status`, `output?`, `error?`, `outputFile?`, `sessionFile?`, `model?`, `thinking?`, `tools?`, `cwd?`, `startedAt`, `finishedAt?`, `activity?`, `currentTool?`, `usage?`. Large output spills to a file.
- Existing saved-session negotiation moved to `subagent_control` `send` on a stopped persisted handle.

### Migration from the 0.0.27 tool surface

- `run` → `subagent` (default blocking). `spawn` → `subagent` with `background: true`.
- `wait`/`status`/`steer`/`stop` commands → `subagent_control` `status`/`send`/`stop`.
- Background completion no longer sends a handle notice that requires `wait`; the report itself arrives as a message. `wake: false` and `/subagents disarm` are removed.
- `steer` → `subagent_control` `send` on a running handle. `resume` by handle → set `persist: true` at launch, then `subagent_control` `send` on the stopped handle. `resume` by session path is removed.
- Parameter schema remains structural for strict-tool providers; runtime validation in `extensions/pi-subagents/params.ts` owns limits and action-specific rules. Consumers must call `validateSubagent()` / `validateControl()` in addition to schema checks.
- Report consumers must read `status`, `output`, `error`, `outputFile`, and `sessionFile` instead of `state.outcome`, `cleanup`, `deadline`, `interruption`, `omittedFields`, `outputTruncation`, or newest-first multi-answer text. `details.results` is still the bounded structured view.
- Tool allowlist guard replaced the multi-command tool readiness probe. The single `get_state` readiness handshake verifies the effective model/thinking before prompting, and reports use the actual assistant message provider/model when available.

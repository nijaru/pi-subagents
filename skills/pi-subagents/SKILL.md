---
name: pi-subagents
description: Use when delegating a self-contained task to a fresh Pi child over RPC, choosing blocking versus background execution, collecting background reports, or steering/continuing/stopping child tasks. Not for persistent agent teams or workflow graphs.
---

# Pi Subagents

Requires Pi 1.3.0+ from a Node/npm installation with the `pi` CLI and Node 22.19+. Delegate when independent execution or context separation outweighs the handoff cost. Keep routine or tightly coupled work local; the parent owns integration and verification.

## Normal workflow

1. Give each child a concrete, self-contained task with evidence, scope, constraints, expected output, and checks. Fresh children do not receive parent conversation history; their own Pi configuration, skills, and applicable AGENTS.md files still load.
2. Call **subagent** for blocking delegation. It returns the child's report when the child finishes. When the next step needs several independent answers, emit up to four blocking calls in one message. Pi runs them in parallel and returns their reports together. Progress updates show activity, current tool, elapsed time, and available token totals, not partial answers.
3. Add `background: true` only when you want to keep working while a child runs. It returns a handle immediately (`sa-<n>`) and the report is delivered into this conversation as a message when the child finishes. Do not poll or wait for it.
4. Inspect reports and changes, integrate, and verify in the parent. Do not duplicate delegated work.

```json
{"prompt":"Review src/client.ts for concrete retry regressions with file/line and evidence. Do not edit files.","tools":["read"],"label":"retry review"}
```

```json
{"prompt":"Investigate the flaky test in tests/parser.test.ts and report root cause with evidence.","background":true,"label":"flaky test"}
```

Optional `label` names the task in reports and the UI (at most 80 characters, one line); handles are the control identities.

## Control

Use **subagent_control** for model calls. A user can inspect a retained result directly with `/subagents sa-1` (substitute the actual handle) without triggering a turn.

- `{"action":"status"}` lists retained children; `{"action":"status","id":"sa-1"}` inspects one.
- `{"action":"send","id":"sa-1","message":"..."}`:
  - If `sa-1` is running, queues a steering instruction after its current turn and tool calls. It cannot interrupt a model request or tool batch; acceptance is not delivery proof, and a cancelled/ambiguous acknowledgment must not be resent blindly.
  - If `sa-1` is stopped and was launched with `persist: true`, resumes it in the background with the message. The report arrives later as a message. Reuses its original tools, model, effort, cwd, and session file.
- `{"action":"stop","id":"sa-1"}` cancels the child, waits for cleanup, and returns its final report (partial output on cancellation). Safe to repeat.

## Tools and write ownership

Omitted `tools` selects active built-in `read`, `grep`, `find`, and `ls`. Request mutation or custom tools explicitly; `tools: []` is reasoning-only. Built-in read-only and reasoning-only work skips ambient extensions and MCP. Mutation/custom tools enable configured mode so policy hooks still run; configured children fail before prompting if a requested tool is missing and block direct or nested calls outside the allowlist. Runtime-only parent tools, providers, and permissions are not inherited. Children are leaves: `subagent`/`subagent_control` cannot be delegated. Tool allowlists are not sandboxes.

Give concurrent writers separate worktrees through `cwd`, including parent-versus-child writers. Processes share the selected workspace; the extension does not arbitrate write ownership.

`model` is an exact `provider/model-id`, defaulting to the parent's model. Omitted `thinking` inherits parent effort for the same model; a different model uses its Pi defaults. Startup verifies the effective model and effort against the request (one internal 30-second handshake) before prompting; an explicit unsupported effort fails before task work. Reports show the verified effective model and effort.

Project trust is not inherited. RPC cannot show trust prompts; set `trustProject: true` for a one-shot `--approve` when child project resources are needed.

## Background delivery

A background child's report is pushed directly into the conversation: as a follow-up while the parent is busy, or by starting a new turn when the parent is idle. Reports arriving together are batched. No `wait` call or unread-report collection is needed. Print/JSON parent sessions do not stay alive for background children.

Aborting the parent, a final parent failure, or tree navigation suppresses pending automatic delivery without stopping the children. Recover reports with `status`. A retryable parent error does not suppress delivery. `stop` claims a pending report; if `send` resumes a child with a pending report, it returns the prior report with the running handle.

A report can be `completed`, `failed`, `cancelled`, or `incomplete`. Failed/cancelled/incomplete reports still arrive so the parent can decide how to recover. If a report is lost after compaction, use `subagent_control` `status` to inspect retained children.

## Continue a stopped child

Children are ephemeral by default. Set `persist: true` at launch when the saved conversation will help recovery; results include `sessionFile` only when the file exists and cleanup was confirmed. Saved conversations may contain prompts and tool results and are not complete token traces.

Resume with `subagent_control` `{"action":"send","id":"sa-1","message":"..."}` on a stopped persisted handle. It runs in the background in the original workspace with the original launch settings. A child without a saved session cannot be resumed; start a new child with enough context instead. Resume is not rollback: reconcile mutations before continuing.

Do not open a persisted child session elsewhere while a child may still be running. Only one run per session file is allowed in the parent session.

## Recovery and limits

| Resource | Limit |
| --- | --- |
| Active children | 4 per parent session; excess starts are rejected |
| Retained children | 32; oldest finished entries are evicted first |
| Prompt/steering message | 100 KiB |
| Inline output | 40 KiB; larger output is written to a file named `outputFile` |
| Error/stderr | 8 KiB |

`completed` means a final assistant answer (`stop`). `incomplete` means the model output-token limit, not success. `failed` carries `error` (provider/RPC/exit cause plus bounded stderr); `cancelled` and failures retain partial visible output when available. Reports include completed answers from before steering (2 MiB shared limit for earlier answers) and the last answer, excluding tool-use narration on success. Only the last answer determines success.

Never relaunch or replay automatically after a failure or timeout; there is no execution timeout parameter. Before continuing interrupted mutations, inspect retained output and reconcile workspace/external effects: a partial report is not rollback and an observed tool start does not prove its effects succeeded or failed. Large output may be truncated inline; read `outputFile` when needed.

Quit, reload, or session replacement cancels active children and discards handles; background work needs a live parent. Cleanup closes child RPC stdin so Pi shuts down normally, then escalates to `SIGTERM`/`SIGKILL` for the process group if needed. If cleanup is unconfirmed, resume is disabled. Check for remaining work before retrying. A child with shell access can produce effects outside that group; the tool is not a sandbox.

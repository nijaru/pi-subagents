---
name: pi-subagents
description: Use when delegating independent work to a Pi child, choosing blocking or background execution, steering a run, or continuing a saved conversation. Not for persistent teams or workflow graphs.
---

# Pi subagents

Delegate when isolation or parallel work helps. Keep tightly coupled work local. The parent owns integration and verification. Children don't see the parent conversation and can't delegate.

## Choose the call

- **Need the answer next?** Call `subagent` with a prompt. For independent tasks, emit up to four blocking calls in one assistant message. Pi runs them in parallel. Give each child the evidence, scope, constraints, expected output and checks it needs.
- **Have other work now?** Set `background: true` in a live TUI or RPC session. Keep working without polling or duplicating the task. Reports join the next successful parent turn boundary or start a turn when idle. Print and JSON hosts reject background launches.
- **Expect a follow-up?** Set `persist: true` on the first call. Otherwise the child is ephemeral. Saving writes prompts and tool results to disk.

```json
{"prompt":"Review src/parser.ts for regressions in quoted fields. Cite file and line and give a minimal failing input. Do not edit.","label":"parser review","persist":true}
```

Omit `tools` for read-only work. The child gets only the active subset of `read`, `grep`, `find`, `ls` (often just `read`). An explicit list is exact: every tool must be active or callable in the parent. Use `tools: []` for reasoning only. Request `bash`, `edit`, `write` or custom tools explicitly. Give concurrent writers separate worktrees via `cwd`, including parent versus child. Tool allowlists aren't sandboxes.

`model` is an exact `provider/model-id`. Omit it to inherit the parent model. Omitted `thinking` inherits parent effort for the same model or uses a different model's default. Mutation and custom tools load normal Pi configuration; `fullConfig: true` opts read-only tasks in, including when the model comes from an extension. Include `codemode` or `tool_search` alongside MCP tools that require them. The child waits for MCP discovery and fails before model work if a requested tool is inactive or unavailable. Parent-only tools and provider state aren't copied. Use `trustProject: true` only for an approved one-shot project load; it isn't inherited or repeated.

## Correct, stop, or continue

Every execution gets its own handle. Use the actual ID, not a label. **Only `subagent` launches work.**

| Goal | Call |
| --- | --- |
| Recover handles after compaction | `subagent_control({action:"status"})` |
| Inspect one run or read its report | `subagent_control({action:"status", id:"sa-42"})` |
| Correct a running child | `subagent_control({action:"steer", id:"sa-42", message:"Also check embedded newlines."})` |
| Cancel and collect a run | `subagent_control({action:"stop", id:"sa-42"})` |
| Continue a finished saved run | `subagent({resume:"sa-42", prompt:"Verify the proposed fix against the failing case."})` |

Steering queues after the current response and tool batch. It never starts another run. Acknowledgement isn't proof of delivery; don't replay an ambiguous request.

Resume the latest `resumable` handle only. The new run blocks unless `background: true`. It inherits the original tools, model, effort, workspace and configuration. Omit those fields. You can change the label and explicitly approve the project again. Use the **new ID** for further work. Earlier reports remain available and point to `continuedBy`. Never pass a file path or open a session elsewhere while it may be in use.

## Recovery

- `completed` requires Pi to start the submitted prompt and settle the run with a final answer. `incomplete` means output limit. For `failed` or `cancelled`, inspect the error and partial output. Reconcile side effects before retrying. Read `outputFile` if the 40 KiB preview isn't enough.
- A parent abort, final failure or tree navigation suppresses pending delivery without stopping children. Inspect by handle. Quit, reload or session replacement cancels live work and drops handles. Accumulated usage can still reach the parent ledger. Only the latest 32 finished runs are retained.
- There's no execution deadline. Stop a stuck child explicitly. If cleanup was unconfirmed, check for surviving work before starting over. A user can inspect a report without a model turn via `/subagents sa-42`.

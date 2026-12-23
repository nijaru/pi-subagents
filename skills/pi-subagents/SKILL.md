---
name: pi-subagents
description: Use when delegating work to Pi subagents, coordinating parallel tasks, or steering, resuming or recovering a child run.
---

# Pi subagents

Delegate a question or deliverable the child can finish without checking back. Keep work local if each step depends on your next decision.

## Set up the handoff

Children can't see your conversation or delegate further. Give each child the relevant facts, where to look, what it may change, and the evidence you need back.

```json
{
  "prompt": "Review src/parser.ts and test/parser.test.ts without editing. An import split a quoted CSV field at an embedded newline. Trace how the parser handles that newline. Return a minimal input, expected and predicted records, and the responsible file and line. If the parser handles it correctly, cite the evidence instead.",
  "label": "CSV regression"
}
```

- **Known files:** Name the paths and omit `tools`. The default is often just `read`.
- **Discovery or tests:** Request available search tools or `tools: ["read", "bash"]` if shell access is appropriate. Explicit lists replace defaults.
- **Implementation:** Include `edit` or `write` as needed. Isolate concurrent writers, yourself included, in separate worktrees. Set `cwd` to an existing worktree.
- **Reasoning only:** Set `tools: []` and put all evidence in the prompt.

Tool lists aren't sandboxes. Children inherit environment credentials. Extension-provided models may need `fullConfig: true` even for read-only work.

## Coordinate and verify

Expect a follow-up? Set `persist: true` at launch. This saves prompts and tool results to disk.

Need the result next? Send up to four independent blocking calls in one message. Use `background: true` only in a live TUI or RPC session with other work to do. Reports arrive automatically. Don't poll or redo the task.

Check the returned evidence or diff and verify the integrated result. `completed` means the child answered. `incomplete` means it hit the output limit. Read `outputFile` if the preview is insufficient.

## Correct or continue

- **Running:** Use `subagent_control` to `steer` a correction or `stop` a stuck run. Steering queues after the current response and tool batch.
- **Saved and finished:** Continue with `subagent({resume:"sa-42", prompt:"Check CRLF too."})` using the latest resumable ID. Use the new ID next time. Resume inherits the saved configuration. Start fresh to change it.
- **Missing or failed run:** Parent interruption can suppress delivery without stopping work. Use `subagent_control({action:"status"})` to recover IDs, then add `id` for one report. Check partial results and side effects before retrying. Cancellation doesn't undo edits.

---
name: pi-subagents
description: Use when delegating work to Pi subagents, coordinating parallel tasks, or steering, resuming or recovering a child run.
---

# Pi subagents

Delegate a deliverable the child can finish without checking back. State what it may change, the evidence you need and how to verify the result.

## Choose the context

- **Fresh:** `subagent({prompt:"Trace quoted newlines through src/parser.ts. Return a minimal failing input and the responsible lines. Don't edit."})`. Include relevant facts: the child doesn't see your conversation. Defaults to `read`, `grep`, `find`, `ls`.
- **Fork:** Add `fork: true` when the evidence is already in your branch. The child inherits the branch, system prompt and active non-delegation tools, including write access if active.
- **Continue:** `subagent({resume:"sa-42", prompt:"Check CRLF too."})`. Use the latest finished handle, then use the new ID next time. Override `label`, `model`, `thinking` or `tools` as needed. Omit `fork` and `cwd`. History lives in memory only.

Explicit `tools` replace defaults. Use `[]` for reasoning only, or include `bash`, `powershell`, `edit` or `write` when needed. If a requested tool is missing in the child workspace, startup fails before the prompt. Children run in process and can't delegate. Tool lists aren't sandboxes. Check `subagent_control({action:"models"})` for model IDs and supported thinking levels.

For validated JSON, pass `schema` with `type: "object"` (up to 16 KiB) on each run, including resumes. The child must call `reply`. It's added automatically even with `tools: []`; don't list it yourself.

## Coordinate and verify

Need results together? Send up to four independent blocking calls in one message. Give concurrent writers separate worktrees via `cwd`, yourself included. Use `background: true` only in a live session with other work to do, never in print or JSON mode. Reports arrive automatically. Don't poll or duplicate work.

- **Running:** `subagent_control({action:"steer", id:"sa-42", message:"Include reconnects."})` sends a correction. `handled` means an extension consumed it instead of queuing it for the model. Use `action:"stop"` with `id` to cancel and get the report.
- **Long runs:** Status shows current operation time separately from total duration. `no events for …` appears after five minutes of silence. A quiet tool may still be working; inspect before stopping or retrying. The user can expand a running call or use `/subagents sa-42` to inspect recent tools locally.
- **Missing report:** `subagent_control({action:"status"})` lists active and up to 32 finished runs. Add `id` for one report. Parent abort, final failure or tree navigation cancels background work and clears pending delivery.
- **Verify:** `completed` means the child answered. Check its evidence or diff. Read `outputFile` if the 40 KiB preview is insufficient. For `incomplete` (output limit), `failed` or `cancelled`, inspect partial results and side effects before retrying. Cancellation doesn't undo edits.

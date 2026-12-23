---
name: pi-subagents
description: Use when choosing child tools or configuration, steering or resuming a Pi subagent, or recovering missing reports and failed runs.
---

# Pi subagents

## Give the child enough context and access

Children can't see the parent conversation. Include the relevant decision or symptom, where to look, and what evidence would settle the question.

Omitting `tools` often gives the child **only `read`**. Give exact paths for a targeted review. For repository discovery, check whether `grep`, `find` or `ls` are available. If shell access is appropriate, request `bash` explicitly. An explicit list replaces the defaults.

```json
{
  "prompt": "Review src/parser.ts and test/parser.test.ts. Importing a quoted field containing a newline creates two records. Trace the parser state across the newline. Return the responsible line, a minimal failing CSV input and the expected records, or explain why the parser isn't responsible. Don't edit files.",
  "label": "CSV regression"
}
```

Tool lists aren't sandboxes. Children inherit environment credentials. `persist: true` also saves prompts and tool results to disk.

## Correct or continue

- **Running:** `subagent_control({action:"steer", id:"sa-42", message:"Check CRLF too."})` queues a correction after the current response and tool batch. Acknowledgement doesn't guarantee delivery. Check the report before repeating it.
- **Finished and resumable:** `subagent({resume:"sa-42", prompt:"Does the same input fail with CRLF?"})` blocks by default. Use the new handle next time. Earlier reports point to `continuedBy`. Start fresh to change tools, model, effort, workspace or configuration.
- **Stuck:** There's no execution deadline. `subagent_control({action:"stop", id:"sa-42"})` cancels and collects the report. Check for surviving work if cleanup was unconfirmed.

## Recover a report

After compaction, list handles with `subagent_control({action:"status"})`. Add `id` to inspect one report. Parent abort, final failure or tree navigation can suppress delivery without stopping children. Only the latest 32 finished runs remain. Quit, reload or session replacement cancels live work and drops handles.

`completed` means a final answer, not verified work. `incomplete` means output limit. For `failed` or `cancelled`, inspect the error and partial output before retrying. Cancellation doesn't undo edits. Read `outputFile` for output beyond the 40 KiB preview.

## Troubleshoot startup

Read-only children normally skip extensions and MCP. Use `fullConfig: true` for extension-provided models. Include `codemode` or `tool_search` alongside MCP tools that require them. Parent-only tools and provider state don't transfer. Project approval is one-shot: pass `trustProject: true` only with authorization, including on resume.

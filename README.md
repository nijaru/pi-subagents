# pi-subagents

Delegate a task to a Pi session running in the parent process. Start with a clean conversation, fork the current branch, or continue an earlier child. The parent gets a report and owns verification and integration.

```bash
pi install npm:@nijaru/pi-subagents
```

Requires Pi 1.11.0 or newer. Restart Pi or use `/reload` after installation. Upgrading? See [Migration](#migration).

## Delegate

Call `subagent` with a self-contained task. A **fresh** child sees the task and workspace resources, not the parent conversation. It starts with `read`, `grep`, `find` and `ls`.

```json
{"prompt":"Review src/parser.ts for regressions. Cite file and line for each finding. Don't edit files."}
```

Use **`fork: true`** when the evidence is already in the conversation. The child gets a copy of the current branch, the parent's system prompt and its active tools except delegation. The copy closes outstanding tool calls with placeholder results. It doesn't change the parent branch. A fork can inherit write access; specify `tools` to narrow it.

```json
{"fork":true,"tools":["read","grep"],"prompt":"Check the proposed fix above against the other parser entry points."}
```

Calls **block by default** and return the finished report. For independent results needed together, emit up to four blocking calls in one assistant message. Give concurrent writers separate worktrees, including the parent if it's editing too.

Use **`background: true`** in a live session when the parent has other work to do. Print and JSON modes reject background calls before launch.

```json
{"prompt":"Trace cancellation through src/client.ts. Report any unhandled exits.","label":"cancellation","background":true}
```

The call returns a handle such as `sa-42`. When the parent is busy, reports join its next successful turn boundary. When idle, Pi starts a follow-up turn with the reports. No polling or wait step is needed.

## Continue in memory

Call `subagent` with **`resume`** and the latest finished handle. No advance setup is needed.

```json
{"resume":"sa-42","prompt":"Which of those exits can leave the connection open? Verify with a test.","tools":["read","bash"],"label":"verify exits"}
```

The follow-up uses the same in-memory conversation and working directory. It inherits the child's label, model, thinking level and tools unless overridden. Omit `fork` and `cwd`. Each call defaults to blocking, even after a background run.

Each run gets a **new handle**. If `sa-43` continues `sa-42`, the earlier report remains available, but only `sa-43` can continue the conversation. Stopping `sa-42` cannot stop `sa-43`. If setup fails before prompting, the previous retained handle becomes resumable again.

## Inspect or correct work

Only `subagent` launches a run. Use `subagent_control` for these actions:

| Call | Effect |
| --- | --- |
| `{"action":"models"}` | Show the parent model and effort, plus scoped or available models and supported thinking levels. |
| `{"action":"status"}` | List active and retained runs without their answers. |
| `{"action":"status","id":"sa-42"}` | Inspect progress or recover one report. |
| `{"action":"steer","id":"sa-42","message":"Include the reconnect path."}` | Send a correction to a running child. If it finished, nothing starts. |
| `{"action":"stop","id":"sa-42"}` | Cancel, wait for disposal and return the report instead of a pending notification. Safe to repeat. |

Steering doesn't interrupt a provider request or tool batch. `queued` doesn’t guarantee delivery. `handled` means an extension consumed the correction without queuing it. Don't resend blindly.

### Watch a run

A blocking call shows the current operation and the whole run on separate clocks:

```text
sa-42 · bash 10m 23s · 1h 25m 3s total · 28 turns · 742,662 tok
```

The model clock spans waiting, thinking and streaming text. When tools run in parallel, the clock follows the newest active call and `+N` counts the others. The TUI redraws locally without sending clock ticks to the parent.

After five minutes without a child session event, Pi warns once and status shows `no events for …`. The next event clears the warning and resets the clock, even if it's another thinking delta or more shell output. A silent build can still be healthy. Inspect before using `/subagents stop sa-42`; silence never cancels or retries a run.

Expand a running call in Pi or use `/subagents sa-42` to inspect up to six recent tools, including short command or path previews and the last line of shell output. These previews stay in memory and aren't included in parent progress, reports or model-facing status. Likely credentials are masked on a best-effort basis; previews can still contain sensitive data.

`/subagents` lists runs. `/subagents stop sa-42` cancels one; the report records activity at cancellation, before cleanup. `/subagents clear` drops finished reports, previews, pending notifications and resume capability.

## Launch options

| `subagent` field | Meaning |
| --- | --- |
| `prompt` | Required task or follow-up, up to 100 KiB UTF-8. The same limit applies to steering messages. |
| `label` | Display name, up to 80 characters on one line. Use handles for control. |
| `fork` | Copy the current parent branch and system prompt. Default `false`. |
| `resume` | Continue the latest retained handle of a child conversation. Incompatible with `fork` and `cwd`. |
| `background` | Return a handle immediately instead of the report. Default `false`. |
| `tools` | Replace defaults with up to 64 distinct built-ins or active or callable parent tools. `[]` means reasoning only. Children cannot delegate. |
| `schema` | JSON Schema with `type: "object"`, up to 16 KiB serialized as UTF-8. Adds `reply` even with `tools: []`. The report returns validated JSON as text; a missing reply fails the run. Supply `schema` again on resume. |
| `cwd` | Existing directory, absolute or relative to the parent's working directory. |
| `model` | Exact `provider/model-id`. Defaults to the parent model for fresh tasks and forks, or the previous child model on resume. |
| `thinking` | Supported effort for the selected model. Inherits the previous effort on resume (same model) or the parent's for the same model, otherwise Pi's default for the new model. |

## Execution and recovery

Children use Pi's `createAgentSession` SDK in the parent process. They share the environment and credentials. Project trust comes from the parent. Built-in tools and reasoning-only tasks skip extension and MCP loading. Custom tools load workspace extensions without interactive dialogs. Requesting MCP tools also starts Pi’s MCP integration. If a requested tool isn’t available in the child workspace, the run fails before prompting. **Tool selection isn't a sandbox.**

- The parent admits four active children and retains the latest 32 finished runs. Eviction also drops pending delivery for that run. Child conversations live in memory; reload, quit or session replacement cancels active runs and discards handles. Reports can still appear in the parent transcript.
- Parent abort, terminal failure or tree navigation cancels active background work and clears pending notifications. Inspect retained reports with `status`. Cancellation doesn't undo side effects. Check what changed before retrying.
- Reports distinguish `completed` (final answer), `incomplete` (output limit), `failed` and `cancelled`. Completed answers before steering are preserved in order, excluding tool narration. Earlier answers share a 2 MiB limit. Pi records child usage in the parent ledger when supported.
- Output over 40 KiB shows a preview and `outputFile` when the full text could be saved. Spill files use exclusive creation under `os.tmpdir()/pi-subagents-<uid>/` with mode `0600`. They can contain sensitive text.

## Development

```bash
bun install --frozen-lockfile
bun run check
```

Pi loads TypeScript directly. Tests use deterministic session doubles and real SDK sessions against a local mock Chat Completions server. No live model calls are required.

## Migration

The in-process runtime needs Pi 1.11.0 for model runtime disposal. Upgrade older hosts before delegating.

From 0.0.33 and earlier:

- Remove the old session-saving, configuration-loading and project-approval flags. Children run in process and inherit parent trust. There are no child session files or path-based continuations. Resume any retained handle in the live parent.
- Fresh defaults now include all four read tools regardless of parent selection. Use `fork: true` for parent context and active non-delegation tools. Specify `tools` explicitly to replace either default.
- Resume accepts label, model, thinking and tool overrides. Check `subagent_control` with `action: "models"` before switching models. Switching models without `thinking` uses the new model's default.
- Parent interruption now cancels background work rather than just suppressing delivery.

From 0.0.27 or earlier, replace `command: "run"` with `subagent({prompt})` and `spawn` with `subagent({prompt, background: true})`. Remove timeout, join, wake and wait parameters. Move inspection and corrections to `subagent_control`. Read flat reports from `details.results`; use `status` with an ID for the full report.

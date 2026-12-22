# pi-subagents

Delegate a task to another Pi process. The child gets its own conversation and returns a report. The parent decides what to delegate, checks the result, and owns integration.

```bash
pi install npm:@nijaru/pi-subagents
```

Requires Pi 1.3.0+ installed through Node/npm and Node.js 22.19+. Standalone Pi binaries aren't supported. Restart Pi or use `/reload` after installation. Upgrading from 0.0.27? See the [migration guide](#migration-from-0027) for breaking changes.

## Delegate

Call `subagent` with a self-contained prompt. The child doesn't see the parent conversation.

```json
{"prompt":"Review the changes in src/parser.ts for regressions. Cite file and line for each finding. Don't edit files."}
```

By default the call returns the finished report. It shows progress through Pi's tool updates when activity changes or a model turn finishes. Progress includes elapsed time, current tool and available token totals, not partial answers or tool arguments.

**If the next step needs several answers**, emit up to four blocking calls in one assistant message. Pi runs them in parallel. Give concurrent writers separate worktrees, including the parent if it's editing too.

**If the parent has independent work**, set `background: true` in a live TUI or RPC session:

```json
{"prompt":"Trace how cancellation propagates through src/client.ts. Report any unhandled exits.","label":"cancellation","background":true,"persist":true}
```

The call returns a run handle such as `sa-42`. When the parent is busy, completed reports join its next successful turn boundary. Pi can use them in its next request without a separate wake-up. When idle, the parent starts a turn with the reports. There's no wait or polling step. Print and JSON hosts reject background work before launch; use blocking calls instead.

## Correct running work or continue a conversation

These are different operations. **Only `subagent` starts work.** `subagent_control` never launches a process.

| `subagent_control` call | Effect |
| --- | --- |
| `{"action":"status"}` | List current and recent runs without copying their answers. |
| `{"action":"status","id":"sa-42"}` | Inspect progress or recover one report. |
| `{"action":"steer","id":"sa-42","message":"Include the reconnect path."}` | Queue a correction for a running child. If it finished, nothing starts. |
| `{"action":"stop","id":"sa-42"}` | Cancel, join cleanup, and return the report instead of a pending notification. Safe to repeat. |

Steering doesn't interrupt a provider request or tool batch. Acknowledgement means queued, not delivered. If acknowledgement is lost, don't resend blindly.

To ask a follow-up after completion, launch the original task with `persist: true`, then call **`subagent`**:

```json
{"resume":"sa-42","prompt":"Which of those exits can leave the connection open? Verify with a test."}
```

The follow-up blocks by default. It gets a **new handle**, say `sa-43`. The report for `sa-42` is still available, and stopping `sa-42` cannot stop `sa-43`. Continue only the latest finished run marked `resumable`. Two calls racing to continue the same run cannot both start.

The new run inherits the workspace, tools, model, effort and configuration. You can change `label` and `background`. Project approval is one-shot: pass `trustProject: true` again if needed. To change tools or workspace, start a fresh task with the relevant context.

## Launch options

| `subagent` field | Meaning |
| --- | --- |
| `prompt` | Required task or follow-up, up to 100 KiB UTF-8. A leading slash is literal text, not a Pi command. |
| `label` | Display name, up to 80 characters on one line. Use handles for control. |
| `background` | Return a handle immediately instead of the report. Default `false`. |
| `persist` | Save the conversation for follow-ups. Default `false`. |
| `resume` | Latest finished handle of a saved conversation. It stays saved; pass only `resume`, `prompt` and optionally `label`, `background`, `trustProject`. |
| `tools` | Omit for the active subset of `read`, `grep`, `find`, `ls` (normally just `read`). An explicit list is exact: up to 64 tools, each active or callable in the parent. Unavailable names fail before launch. Use `[]` for reasoning only. |
| `cwd` | Absolute path or relative to the parent's working directory. |
| `model` | Exact `provider/model-id`. Defaults to the parent's model. |
| `thinking` | Defaults to the parent's effort for the same model, otherwise the new model's Pi default. |
| `fullConfig` | Load normal Pi extensions and MCP even for read-only or reasoning-only work. Use this for extension-provided models. |
| `trustProject` | Pass one-shot `--approve` to load project resources. Parent trust isn't inherited. |

## Execution and recovery

Children run `pi --mode rpc` and cannot delegate. Read-only and reasoning-only tasks normally skip ambient extensions and MCP. Mutation or custom tools, `fullConfig`, and `trustProject` load the configured tool stack. Before the first model request, the child checks that direct tools are active and indirect tools are callable. It waits up to 10 seconds for pending MCP tools after Pi’s own startup checks. The guard blocks direct and nested calls outside the allowlist. Runtime-only parent tools, providers and permission state aren't copied. The child inherits the process environment, including credentials. **Tool allowlists aren't sandboxes.**

Startup verifies model and effort with one `get_state` handshake (30 seconds). There's no execution deadline or separate timeout on Pi's prompt preflight. Stop a stuck child by handle. Cleanup closes RPC stdin, then escalates through `SIGTERM` and `SIGKILL` for surviving POSIX group members. Windows uses `taskkill /t /f` best effort. Unconfirmed cleanup produces a warning and disables resume. A hard crash or processes outside the group can leave work running.

Reports distinguish `completed` (final answer), `incomplete` (output limit), `failed` and `cancelled`. Completed answers before steering are preserved in order, excluding tool narration. Earlier answers share a 2 MiB limit. Success requires Pi to acknowledge the prompt as `started`, then settle the run with a final answer. Inspect partial output and reconcile side effects before retrying: cancellation isn't rollback. On Pi 1.8+, the extension attempts to record accumulated usage in the parent ledger even when shutdown cancels the child and suppresses its report.

- Reports over 40 KiB show a preview and `outputFile` when the full text could be saved. Spill files use exclusive creation under `os.tmpdir()/pi-subagents-<uid>/` with file mode `0600`.
- Saved sessions under `~/.pi/agent/subagents/sessions/` may contain sensitive prompts and tool results. Don't open a file elsewhere while a child may be writing to it. Handles belong to the live parent; saved files outlive them.
- The parent admits four active children and retains the latest 32 finished runs. Parent abort, terminal failure or tree navigation suppresses pending delivery without stopping children. Use `status` to recover reports. Quit, reload or session replacement cancels children and discards handles.

## Human controls

`/subagents` lists runs. `/subagents sa-42` shows one report without prompting a model. `/subagents stop sa-42` cancels a run. `/subagents clear` drops finished handles, including their resume capability, but doesn't delete saved files.

## Development

```bash
bun install --frozen-lockfile
bun run check
```

Pi loads TypeScript directly. Tests use deterministic fake RPC children and real Pi processes with local mock providers. No live model calls are required.

## Migration from 0.0.27

Version 0.0.28 changes the delegation API. Update your prompts and integrations:

- Replace `command: "run"` with `subagent({prompt})` and `spawn` with `subagent({prompt, background: true})`. Remove timeout, join, wake and wait parameters. Background reports arrive directly; there's no inbox, `wait`, or `/subagents disarm`.
- Move `status`, `steer` and `stop` to `subagent_control` with `action` and a single optional or required `id` as shown above. The interim `send` action is gone: use `steer` for corrections and `subagent({resume, prompt})` for follow-ups.
- Resume requires a saved handle, returns a new run ID and defaults to blocking. Paths, configuration overrides and implicit reuse of project approval aren't supported.
- Read `details.results` for flat reports (`id`, `status`, `output`, `error`, optional `outputFile`, `sessionFile`, `usage`, `resumedFrom`, `continuedBy`, `resumable` and launch metadata). Use `status` with an ID for the full report. The previous nested outcome, cleanup, deadline and omission structures are gone.

# pi-subagents

Pi extension for task-first delegation to fresh child Pi processes over the public RPC protocol. One tool exposes `run`, `spawn`, `status`, `wait`, `stop`, and `steer`.

## Stack and checks

TypeScript, Bun. Pi loads the extension directly; no build step.

```bash
bun run check
```

Tests use deterministic fake RPC plus real Pi processes against local mock providers — no live model calls. Keep `README.md` and `skills/pi-subagents/SKILL.md` in sync with behavior changes in the same change. Release through the manual `publish` workflow, never from a working tree. Verify the packed artifact with `npm pack`, extract it, and run a real delegation before dispatching.

## Versioning

Stay on `0.0.x`; bump only the patch component on an authorized release, and put breaking changes in the README migration section. A stability milestone needs an explicit user decision. Never rely on a `0.0.x` range to warn about a break.

## Ownership and contracts

Sources live in `extensions/pi-subagents/`; each module header states its role — read it before editing that file. Load-bearing boundaries:

- Only the execution owner (`execution.ts`, `supervisor.ts`) mutates runtime lifecycle, process/RPC state, deadlines, and leases. The registry (`children.ts`) reserves admission, then creates and starts the execution through the supervisor; it owns handles, joins, and report collection and projects detached snapshots.
- `rpc.ts` owns bounded JSONL framing over an already-owned process; `launch.ts` owns CLI arguments, canonical session paths, workspace checks, and cooperative leases.
- Probe files (`probe-extension.ts`, `probe-protocol.ts`) and `death-watchdog.mjs` (spawned by `process-tree.ts`) load only in children. Public extension API only; no tools. Readiness is reported under the shared startup deadline. The tool-call guard blocks direct/nested calls outside the requested allowlist.
- `response.ts` is the one budgeted report view; `reports.ts` and `render.ts` only format it, with no independent excerpt selection. `observations.ts` and `transcript.ts` are pure bounded reductions (no resource ownership); activity metadata is content-free, and the transcript retains completed visible answers across steering/follow-ups, excluding tool-use narration.
- `startup.ts` is one startup transaction under one absolute deadline for every child (model/effort selection and verification, no model work); exact tool readiness via the probe applies only to configured children (`launch-profile.ts` selects built-in-only vs configured launch).

Children are leaves. Do not add a second scheduler, profile/workflow framework, recursive delegation, tmux dependency, or persistent supervisor daemon without an explicit product decision. `steer` is the supported mid-run control; persisted sessions support later `resume`.

Tool calls may execute in parallel. Reserve admission before starting an execution or invoking callbacks, and through confirmed cleanup, not merely assistant output or leader exit. Cleanup uncertainty keeps its slot and lease reserved even after report collection; it must not erase the primary task outcome. Multi-child waits use one deadline, wake on any selected completion, and acknowledge only returned terminal reports; detach listeners on completion, expiry, or cancellation. Only explicit `run`/`wait`/`stop` retrieval acknowledges reports after budgeting; a terminal report with all of its retained answer text omitted stays unread. Notices and `status` never acknowledge reports. Claim each child's wake intent once; dropped notices never consume reports. Session shutdown fences notifications before aborting and joining children.

Use the exact tool probe and nested-tool restrictions only for configured children. Do not bypass child restrictions. Keep usage on the child report and TUI rows compact. Tool allowlists are not sandboxes; concurrent writers need separate worktrees.

Hold persisted-session leases through cleanup, including for newly created sessions. Never reclaim an orphaned lease by time or PID alone; ordinary Pi processes do not honor these cooperative leases. Reject the active parent session as a resume target.

Preserve meaningful failure states (including `incomplete`) and truthful truncation metadata. Drain buffered stdout before classifying an unexpected exit. Steering joins the child's readiness outcome, not a separate polling deadline. A configured execution timeout or cancellation outranks assistant outcomes. Initial prompt acknowledgment may include model-backed preflight; do not impose a separate control timeout on it. RPC mode cannot show the project-trust prompt; `trustProject` is the explicit one-shot `--approve`, and parent trust is not inherited. Disarm pending wakes on abort or final failure, not on an error Pi can still retry. Expose an explicit disarm command for already-idle parents. Never wake a replaced or closed session, and never evict unread reports. A cancelled foreground join still joins cleanup after its join budget expires. RPC cancellation after a write has unknown acceptance; never replay automatically.

Pi 1.3.0 is the minimum supported host. The child requires a Node/npm Pi installation and the `pi` CLI, not a standalone binary. Keep host-provided peer ranges at `*` per Pi's package contract.

/** One handle per execution. Active runs own in-memory sessions; only a conversation's tip can continue it. */
import { randomInt } from "node:crypto";
import { SessionManager, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { ChildRun, type SessionHandle } from "./child.ts";
import type { ToolStep } from "./tool-activity.ts";
import { MAX_CONCURRENCY, MAX_RETAINED } from "./limits.ts";
import { failed, type ChildResult, type ChildSettings, type ChildTask, type LaunchOptions } from "./types.ts";

interface ManagerHooks {
  createSession(task: ChildTask, sessionManager: SessionManager, parentRegistry?: ModelRegistry): Promise<SessionHandle>;
  onBackgroundResults?(results: ChildResult[]): void;
  onUsage?(result: ChildResult): void;
}

interface Active { run: ChildRun; notify: boolean }
interface Finished { result: ChildResult; steps: readonly ToolStep[]; settings: ChildSettings; sessionManager?: SessionManager }

export class SubagentManager {
  private readonly active = new Map<string, Active>();
  private readonly finished = new Map<string, Finished>();
  private readonly pending = new Map<string, ChildResult>();
  private scheduled?: ReturnType<typeof setImmediate>;
  private busy = false;
  private closed = false;
  private nextHandle = randomInt(1, 1_000_000);

  constructor(private readonly hooks: ManagerHooks) {}

  start(options: LaunchOptions, signal?: AbortSignal, {
    onProgress, onQuiet, parentRegistry,
  }: {
    onProgress?: (result: ChildResult) => void;
    onQuiet?: (result: ChildResult) => void;
    parentRegistry?: ModelRegistry;
  } = {}) {
    if (signal?.aborted) throw new Error("Subagent cancelled.");
    if (this.closed) throw new Error("The parent session is closing; no new children can start.");
    if (this.active.size >= MAX_CONCURRENCY) throw new Error(`Too many active subagents (maximum ${MAX_CONCURRENCY}).`);

    const handle = `sa-${this.nextHandle++}`;
    const { prompt, schema, background, ...request } = options;
    let sessionManager: SessionManager;
    let settings: ChildSettings;
    let task: ChildTask;
    if ("resume" in request) {
      const prior = this.finished.get(request.resume);
      if (!prior) {
        if (this.active.has(request.resume)) throw new Error(`Child ${request.resume} is still running. Use steer to correct it.`);
        throw this.unknown(request.resume);
      }
      if (prior.result.continuedBy) throw new Error(`Child ${request.resume} already continued as ${prior.result.continuedBy}. Inspect that run instead.`);
      if (!prior.sessionManager) throw new Error(`No resumable session for ${request.resume}.`);
      const model = request.model ?? prior.settings.model;
      const modelChanged = request.model !== undefined && request.model !== prior.settings.model;
      settings = {
        ...prior.settings,
        label: request.label ?? prior.settings.label,
        model,
        thinking: request.thinking ?? (modelChanged ? undefined : prior.settings.thinking),
        tools: request.tools ? Object.freeze([...request.tools]) : prior.settings.tools,
      };
      task = { ...settings, prompt, schema, resumedFrom: request.resume };
      // Transfer the conversation before session creation or any progress callback.
      sessionManager = prior.sessionManager;
      delete prior.sessionManager;
      prior.result.continuedBy = handle;
      delete prior.result.resumable;
    } else {
      const { fork, forkEntries, ...config } = request;
      sessionManager = SessionManager.inMemory(config.cwd, undefined, forkEntries ? [...forkEntries] : undefined);
      settings = { ...config, tools: Object.freeze([...config.tools]) };
      task = { ...settings, prompt, schema, forked: fork };
    }

    const run = new ChildRun(Object.freeze(task), handle, sessionManager, {
      createSession: (child, session) => this.hooks.createSession(child, session, parentRegistry),
      onQuiet,
      onProgress: background ? undefined : onProgress,
    });
    const active = { run, notify: background };
    this.active.set(handle, active);
    const abort = () => run.cancel();
    if (!background) signal?.addEventListener("abort", abort, { once: true });
    const done = run.done.then((result) => {
      signal?.removeEventListener("abort", abort);
      this.active.delete(handle);
      if (!this.closed) {
        const resolvedSettings = {
          ...settings, model: run.resolvedModel ?? result.model, thinking: result.thinking ?? settings.thinking,
        };
        const finished: Finished = { result, settings: resolvedSettings, steps: run.steps };
        if (result.resumedFrom && !run.promptStarted && failed(result)) {
          const prior = this.finished.get(result.resumedFrom);
          if (prior) {
            prior.sessionManager = sessionManager;
            prior.result.resumable = true;
            delete prior.result.continuedBy;
          }
        } else {
          result.resumable = true;
          finished.sessionManager = sessionManager;
        }
        if (this.finished.size >= MAX_RETAINED) {
          const oldest = this.finished.keys().next().value!;
          this.finished.delete(oldest);
          this.pending.delete(oldest);
        }
        this.finished.set(handle, finished);
        if (active.notify) {
          this.pending.set(handle, result);
          this.scheduleIdleDelivery();
        }
      }
      // Shutdown suppresses reports, not the cost of work already performed.
      if (result.usage) {
        try { this.hooks.onUsage?.(result); } catch { /* Usage is best effort. */ }
      }
      return structuredClone(result);
    });
    return { handle, snapshot: run.snapshot(), done };
  }

  // While Pi is working, turn boundaries consume reports before the next model request.
  // Only an idle parent needs a new turn. Recheck after batching same-tick completions.
  setBusy(busy: boolean): void {
    this.busy = busy;
    if (!busy) this.scheduleIdleDelivery();
  }

  private scheduleIdleDelivery(): void {
    if (this.busy || this.scheduled || !this.pending.size) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      if (this.busy || this.closed || !this.pending.size) return;
      if (!this.hooks.onBackgroundResults) return;
      const reports = this.takeReports();
      try { this.hooks.onBackgroundResults(reports); } catch {
        // Retry at the next boundary, not in a busy loop.
        for (const { id } of reports) {
          const retained = this.finished.get(id);
          if (retained) this.pending.set(id, retained.result);
        }
      }
    });
  }

  takeReports(): ChildResult[] {
    const reports = Array.from(this.pending.values(), (result) => structuredClone(result));
    this.pending.clear();
    return reports;
  }

  cancelBackground(): void {
    this.pending.clear();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    for (const record of this.active.values()) {
      if (!record.notify) continue;
      record.notify = false;
      record.run.cancel();
    }
  }

  private unknown(id: string): Error {
    return new Error(`Unknown child: ${id}. Use subagent_control status to list retained runs.`);
  }

  /** Local UI only. Never put tool previews into serialized results. */
  live(id: string): Pick<ChildRun, "snapshot" | "steps" | "done"> | undefined {
    return this.active.get(id)?.run;
  }

  steps(id: string): readonly ToolStep[] {
    return this.live(id)?.steps ?? this.finished.get(id)?.steps ?? [];
  }

  inspect(id: string): ChildResult {
    const active = this.active.get(id);
    if (active) return active.run.snapshot();
    const prior = this.finished.get(id);
    if (!prior) throw this.unknown(id);
    return structuredClone(prior.result);
  }

  list(): ChildResult[] {
    // Do not serialize every retained answer into the parent's session for a list request.
    const rows = Array.from(this.active.values(), ({ run }) => run.snapshot());
    for (const { result } of this.finished.values()) {
      const { output: _output, error: _error, outputFile: _outputFile, ...summary } = result;
      rows.push(structuredClone(summary));
    }
    return rows;
  }

  async steer(id: string, message: string, signal?: AbortSignal) {
    const active = this.active.get(id);
    if (!active) {
      if (!this.finished.has(id)) throw this.unknown(id);
      throw new Error(`Child ${id} has finished. No instruction sent. Inspect its report before continuing.`);
    }
    const disposition = await active.run.steer(message, signal);
    return { result: active.run.snapshot(), disposition };
  }

  async stop(id: string): Promise<ChildResult> {
    this.pending.delete(id);
    const active = this.active.get(id);
    if (!active) return this.inspect(id);
    active.notify = false;
    active.run.cancel();
    return structuredClone(await active.run.done);
  }

  pruneFinished(): number {
    const count = this.finished.size;
    this.finished.clear();
    this.pending.clear();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    return count;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelBackground();
    this.finished.clear();
    await Promise.all(Array.from(this.active.values(), ({ run }) => {
      run.cancel();
      return run.done;
    }));
  }
}

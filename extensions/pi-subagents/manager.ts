/** One handle per execution. Active runs own processes; only a conversation's tip can continue it. */
import { randomInt, randomUUID } from "node:crypto";
import { ChildRun } from "./child.ts";
import { MAX_CONCURRENCY, MAX_RETAINED } from "./limits.ts";
import type { ChildResult, ChildSettings, ChildTask, LaunchOptions } from "./types.ts";

interface ManagerHooks {
  onBackgroundResults?(results: ChildResult[]): void;
  onUsage?(result: ChildResult): void;
}

interface Active { run: ChildRun; notify: boolean }
interface Finished { result: ChildResult; settings?: ChildSettings }

export class SubagentManager {
  private readonly active = new Map<string, Active>();
  private readonly finished = new Map<string, Finished>();
  private readonly pending = new Map<string, ChildResult>();
  private scheduled?: ReturnType<typeof setImmediate>;
  private busy = false;
  private closed = false;
  private nextHandle = randomInt(1, 1_000_000);

  constructor(private readonly hooks: ManagerHooks = {}) {}

  start(options: LaunchOptions, signal?: AbortSignal, onProgress?: (result: ChildResult) => void) {
    if (signal?.aborted) throw new Error("Subagent cancelled.");
    if (this.closed) throw new Error("The parent session is closing; no new children can start.");
    if (this.active.size >= MAX_CONCURRENCY) throw new Error(`Too many active subagents (maximum ${MAX_CONCURRENCY}).`);

    const handle = `sa-${this.nextHandle++}`;
    const { prompt, background, trustProject, ...request } = options;
    const runSpec = { id: randomUUID(), prompt, trustProject };
    let settings: ChildSettings;
    let task: ChildTask;
    if ("resume" in request) {
      const prior = this.finished.get(request.resume);
      if (!prior) {
        if (this.active.has(request.resume)) throw new Error(`Child ${request.resume} is still running. Use steer to correct it.`);
        throw this.unknown(request.resume);
      }
      if (prior.result.continuedBy) throw new Error(`Child ${request.resume} already continued as ${prior.result.continuedBy}. Inspect that run instead.`);
      if (!prior.settings || !prior.result.sessionFile) throw new Error(`No resumable session for ${request.resume}. Start with persist: true to save a conversation.`);
      settings = { ...prior.settings, label: request.label ?? prior.settings.label };
      task = { ...settings, ...runSpec, resumedFrom: request.resume, resumeFile: prior.result.sessionFile };
      // Transfer the right to append synchronously, before any callback or spawn.
      prior.result.continuedBy = handle;
      delete prior.result.resumable;
      prior.settings = undefined;
    } else {
      const { persist, ...config } = request;
      settings = { ...config, tools: Object.freeze([...config.tools]) };
      task = { ...settings, ...runSpec, persist };
    }

    const run = new ChildRun(Object.freeze(task), handle, { onProgress: background ? undefined : onProgress });
    const active = { run, notify: background };
    this.active.set(handle, active);
    const abort = () => run.cancel();
    if (!background) signal?.addEventListener("abort", abort, { once: true });
    const done = run.done.then((result) => {
      signal?.removeEventListener("abort", abort);
      this.active.delete(handle);
      if (!this.closed) {
        if (this.finished.size >= MAX_RETAINED) this.finished.delete(this.finished.keys().next().value!);
        // Remember resolved defaults, but never carry --approve into another process.
        const saved = result.sessionFile ? {
          ...settings, model: settings.model ?? run.resolvedModel ?? result.model, thinking: settings.thinking ?? result.thinking,
          fullConfig: settings.fullConfig || trustProject,
        } : undefined;
        if (saved) result.resumable = true;
        this.finished.set(handle, { result, settings: saved });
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
      try { this.hooks.onBackgroundResults?.(this.takeReports()); } catch { /* Still available by handle. */ }
    });
  }

  takeReports(): ChildResult[] {
    const reports = Array.from(this.pending.values(), (result) => structuredClone(result));
    this.pending.clear();
    return reports;
  }

  disarmBackground(): void {
    this.pending.clear();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    for (const record of this.active.values()) record.notify = false;
  }

  private unknown(id: string): Error {
    return new Error(`Unknown child: ${id}. Use subagent_control status to list retained runs.`);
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
      const { output: _output, error: _error, outputFile: _outputFile, sessionFile: _sessionFile, ...summary } = result;
      rows.push(structuredClone(summary));
    }
    return rows;
  }

  async steer(id: string, message: string, signal?: AbortSignal): Promise<ChildResult> {
    const active = this.active.get(id);
    if (!active) {
      if (!this.finished.has(id)) throw this.unknown(id);
      throw new Error(`Child ${id} has finished. No instruction sent. Inspect its report before continuing.`);
    }
    await active.run.steer(message, signal);
    return active.run.snapshot();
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
    this.disarmBackground();
    this.finished.clear();
    await Promise.all(Array.from(this.active.values(), ({ run }) => {
      run.cancel();
      return run.done;
    }));
  }
}

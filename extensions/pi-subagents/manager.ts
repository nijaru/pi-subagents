/** Session registry: admission, handles, joins, control and one-shot background delivery. */
import { randomInt, randomUUID } from "node:crypto";
import { ChildRun } from "./child.ts";
import { MAX_CONCURRENCY, MAX_RETAINED } from "./limits.ts";
import type { ChildResult, ChildTask, LaunchOptions } from "./types.ts";

export interface ManagerHooks {
  onBackgroundResults?(results: ChildResult[]): void;
  onUsage?(result: ChildResult): void;
}

type ChildRecord = { task: ChildTask } & (
  | { state: "running"; run: ChildRun; notify: boolean }
  | { state: "finished"; result: ChildResult }
);

function snapshot(record: ChildRecord): ChildResult {
  return record.state === "running" ? record.run.snapshot() : structuredClone(record.result);
}

export class SubagentManager {
  private readonly records = new Map<string, ChildRecord>();
  // Object identity belongs to one execution, even when a handle is reused.
  private readonly pending = new Set<ChildResult>();
  private scheduled?: ReturnType<typeof setImmediate>;
  private closed = false;
  private nextHandle = randomInt(1, 1_000_000);

  constructor(private readonly hooks: ManagerHooks = {}) {}

  private admit(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Subagent cancelled.");
    if (this.closed) throw new Error("The parent session is closing; no new children can start.");
    const active = [...this.records.values()].filter((record) => record.state === "running");
    if (active.length >= MAX_CONCURRENCY) {
      throw new Error(`Too many active subagents (maximum ${MAX_CONCURRENCY}). Wait for or stop active work before starting more.`);
    }
  }

  start({ background, ...options }: LaunchOptions, signal?: AbortSignal, onProgress?: (result: ChildResult) => void) {
    this.admit(signal);
    const handle = `sa-${this.nextHandle++}`;
    const task = Object.freeze({ ...options, id: randomUUID(), tools: Object.freeze([...options.tools]) });
    return this.launch(handle, task, background, background ? undefined : onProgress);
  }

  private launch(handle: string, task: ChildTask, notify: boolean, onProgress?: (result: ChildResult) => void) {
    // Only send on a finished handle can reopen its private session file.
    this.records.delete(handle);
    if (this.records.size >= MAX_RETAINED) {
      for (const [id, record] of this.records) {
        if (record.state === "finished") { this.records.delete(id); break; }
      }
    }
    const run = new ChildRun(task, handle, { onProgress });
    const running: ChildRecord = { task, state: "running", run, notify };
    this.records.set(handle, running);
    void run.done.then((result) => {
      this.records.set(handle, { task, state: "finished", result });
      if (this.closed) return;
      if (running.notify) this.queue(result);
      try { this.hooks.onUsage?.(result); } catch { /* Usage is best effort. */ }
    });
    return { handle, snapshot: run.snapshot(), done: run.done };
  }

  private queue(result: ChildResult): void {
    this.pending.add(result);
    this.scheduled ??= setImmediate(() => {
      this.scheduled = undefined;
      const batch = [...this.pending];
      this.pending.clear();
      if (!batch.length || this.closed) return;
      try { this.hooks.onBackgroundResults?.(batch); } catch { /* Reports remain in status. */ }
    });
  }

  private lookup(id: string): ChildRecord {
    const record = this.records.get(id.trim());
    if (!record) throw new Error(`Unknown child: ${id.trim()}. Use subagent_control status to list retained children.`);
    return record;
  }

  status(id?: string): ChildResult[] {
    return id === undefined ? Array.from(this.records.values(), snapshot) : [snapshot(this.lookup(id))];
  }

  async join(handle: string, signal?: AbortSignal): Promise<ChildResult> {
    const record = this.lookup(handle);
    if (record.state === "finished") return snapshot(record);
    const abort = () => record.run.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try { return await record.run.done; }
    finally { signal?.removeEventListener("abort", abort); }
  }

  async stop(handle: string): Promise<ChildResult> {
    const record = this.lookup(handle);
    if (record.state === "finished") {
      this.pending.delete(record.result);
      return snapshot(record);
    }
    record.notify = false;
    record.run.cancel();
    return record.run.done;
  }

  disarmBackground(): number {
    let count = this.pending.size;
    this.pending.clear();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    for (const record of this.records.values()) {
      if (record.state !== "running" || !record.notify) continue;
      record.notify = false;
      count++;
    }
    return count;
  }

  async send(handle: string, message: string, signal?: AbortSignal): Promise<{
    mode: "steered" | "resumed"; result: ChildResult; previous?: ChildResult;
  }> {
    const record = this.lookup(handle);
    if (record.state === "running") {
      await record.run.steer(message, signal);
      return { mode: "steered", result: snapshot(record) };
    }
    this.admit(signal);
    const resume = record.result.sessionFile;
    if (!resume) throw new Error(`Child ${handle} has no saved session; start it with persist: true to continue it.`);
    const task = Object.freeze({ ...record.task, id: randomUUID(), prompt: message, resume });
    // A queued report belongs to the previous run. Return it with send, not as a stale wake.
    const previous = this.pending.delete(record.result) ? snapshot(record) : undefined;
    const started = this.launch(record.result.id, task, true);
    return { mode: "resumed", result: started.snapshot, previous };
  }

  pruneFinished(): number {
    let removed = 0;
    for (const [handle, record] of this.records) {
      if (record.state === "running") continue;
      this.records.delete(handle);
      removed++;
    }
    return removed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.disarmBackground();
    const joins = [];
    for (const record of this.records.values()) {
      if (record.state !== "running") continue;
      record.run.cancel();
      joins.push(record.run.done);
    }
    await Promise.all(joins);
    this.records.clear();
  }
}

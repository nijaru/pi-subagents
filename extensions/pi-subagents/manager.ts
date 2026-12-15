/** Live child registry: admission, handles, foreground joins, background notification, send/stop/status, shutdown. */
import { randomInt, randomUUID } from "node:crypto";
import * as path from "node:path";
import { startChild, type ChildRun } from "./child.ts";
import { MAX_CONCURRENCY, MAX_RETAINED } from "./limits.ts";
import type { ChildResult, ChildStatus, ChildTask, ThinkingLevel } from "./types.ts";

export interface ManagerHooks {
  onBackgroundResult?(result: ChildResult): void;
  onUsage?(result: ChildResult): void;
}

export interface StartOptions {
  prompt: string;
  label?: string;
  background: boolean;
  cwd: string;
  tools: string[];
  model?: string;
  thinking?: ThinkingLevel;
  persist?: boolean;
  resume?: string;
  trustProject?: boolean;
  fullConfig?: boolean;
}

interface ChildRecord {
  readonly handle: string;
  task: ChildTask;
  background: boolean;
  status: ChildStatus;
  result?: ChildResult;
  run?: ChildRun;
  done?: Promise<ChildResult>;
}

export class SubagentManager {
  private readonly records = new Map<string, ChildRecord>();
  private readonly activeSessions = new Set<string>();
  private activeCount = 0;
  private closed = false;
  private nextHandle = randomInt(1, 1_000_000);

  constructor(private readonly hooks: ManagerHooks = {}) {}

  get isClosed(): boolean { return this.closed; }

  start(options: StartOptions): { handle: string; snapshot: ChildResult; done: Promise<ChildResult> } {
    if (this.closed) throw new Error("The parent session is closing; no new children can start.");
    if (this.activeCount >= MAX_CONCURRENCY) {
      throw new Error(`Too many active subagents (maximum ${MAX_CONCURRENCY}). Wait for or stop active work before starting more.`);
    }
    if (options.resume !== undefined) {
      const key = path.resolve(options.resume);
      if (this.activeSessions.has(key)) throw new Error(`Child session is already running: ${options.resume}`);
    }
    this.evictForSpace();
    const handle = `sa-${this.nextHandle++}`;
    const task: ChildTask = {
      id: randomUUID(),
      prompt: options.prompt,
      ...(options.label !== undefined ? { label: options.label } : {}),
      cwd: options.cwd,
      tools: Object.freeze([...options.tools]),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
      ...(options.persist !== undefined ? { persist: options.persist } : {}),
      ...(options.resume !== undefined ? { resume: options.resume } : {}),
      ...(options.trustProject !== undefined ? { trustProject: options.trustProject } : {}),
      ...(options.fullConfig !== undefined ? { fullConfig: options.fullConfig } : {}),
    };
    const record: ChildRecord = { handle, task, background: options.background, status: "running" };
    this.records.set(handle, record);
    const run = this.launch(record, task, options.background);
    return { handle, snapshot: run.snapshot(), done: run.done };
  }

  private evictForSpace(): void {
    while (this.records.size >= MAX_RETAINED) {
      const oldest = [...this.records.values()].find((record) => record.status !== "running");
      if (!oldest) throw new Error("Retained child results are full of active children.");
      this.records.delete(oldest.handle);
    }
  }

  private launch(record: ChildRecord, task: ChildTask, background: boolean): ChildRun {
    const run = startChild(task, record.handle);
    record.task = task;
    record.background = background;
    record.status = "running";
    record.result = undefined;
    record.run = run;
    this.activeCount++;
    const sessionKey = task.resume !== undefined ? path.resolve(task.resume) : undefined;
    if (sessionKey) this.activeSessions.add(sessionKey);
    const done = run.done.then((result) => {
      record.run = undefined;
      record.status = result.status;
      record.result = result;
      this.activeCount--;
      if (sessionKey) this.activeSessions.delete(sessionKey);
      if (!this.closed) {
        try { this.hooks.onUsage?.(result); } catch { /* Usage is best effort. */ }
        if (record.background) {
          try { this.hooks.onBackgroundResult?.(result); } catch { /* Report stays in status. */ }
        }
      }
      return result;
    });
    record.done = done;
    return run;
  }

  private lookup(id: string): ChildRecord {
    const trimmed = id.trim();
    const record = this.records.get(trimmed);
    if (!record) throw new Error(`Unknown child: ${trimmed}. Use subagent_control status to list retained children.`);
    return record;
  }

  private snapshot(record: ChildRecord): ChildResult {
    if (record.run) return record.run.snapshot();
    if (record.result) return structuredClone(record.result);
    return { id: record.handle, status: record.status, startedAt: Date.now(), tools: [...record.task.tools], cwd: record.task.cwd };
  }

  status(id?: string): ChildResult[] {
    if (id !== undefined) return [this.snapshot(this.lookup(id))];
    return [...this.records.values()].map((record) => this.snapshot(record));
  }

  async join(handle: string, signal?: AbortSignal): Promise<ChildResult> {
    const record = this.lookup(handle);
    const done = record.done;
    if (!done) return this.snapshot(record);
    const abort = () => { record.run?.cancel(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await done;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async stop(handle: string): Promise<ChildResult> {
    const record = this.lookup(handle);
    record.background = false;
    if (!record.run) return this.snapshot(record);
    record.run.cancel();
    return record.done ?? this.snapshot(record);
  }

  /** Disarm pending background report delivery without stopping children. */
  disarmBackground(): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (!record.background) continue;
      record.background = false;
      count++;
    }
    return count;
  }

  /** Steer a running child, or resume a stopped persisted child in the background. */
  async send(handle: string, message: string, signal?: AbortSignal): Promise<{ mode: "steered" | "resumed"; result: ChildResult }> {
    const record = this.lookup(handle);
    if (record.run) {
      await record.run.steer(message, signal);
      return { mode: "steered", result: this.snapshot(record) };
    }
    if (this.closed) throw new Error("The parent session is closing; no children can resume.");
    const sessionFile = record.result?.sessionFile;
    if (!sessionFile) throw new Error(`Child ${handle} has no saved session; start it with persist: true to continue it.`);
    if (this.activeCount >= MAX_CONCURRENCY) {
      throw new Error(`Too many active subagents (maximum ${MAX_CONCURRENCY}). Wait for or stop active work before continuing.`);
    }
    const key = path.resolve(sessionFile);
    if (this.activeSessions.has(key)) throw new Error(`Child session is already running: ${sessionFile}`);
    const task: ChildTask = {
      ...record.task,
      id: randomUUID(),
      prompt: message,
      resume: sessionFile,
    };
    const run = this.launch(record, task, true);
    return { mode: "resumed", result: run.snapshot() };
  }

  pruneFinished(): number {
    let removed = 0;
    for (const [handle, record] of this.records) {
      if (record.status === "running") continue;
      this.records.delete(handle);
      removed++;
    }
    return removed;
  }

  async close(): Promise<void> {
    this.closed = true;
    const records = [...this.records.values()];
    for (const record of records) record.run?.cancel();
    await Promise.all(records.flatMap((record) => record.done ? [record.done] : []));
    this.records.clear();
    this.activeSessions.clear();
  }
}

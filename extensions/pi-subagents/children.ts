/** Session registry: handles, admission reservation, joins, report collection/retention, and shutdown fencing. Reserves admission, then creates and starts the execution through the supervisor. */
import { randomInt, randomUUID } from "node:crypto";
import { truncateOutput } from "./bounds.ts";
import { MAX_CONCURRENCY, MAX_DIAGNOSTIC_BYTES, MAX_RETAINED_RUNS } from "./limits.ts";
import type { ChildExecution, ChildSupervisor, ChildTask, ExecutionReport, ExecutionSnapshot } from "./execution.ts";
import type { ChildResult } from "./types.ts";

export type StartChild = Omit<ChildTask, "id"> & { wake?: boolean };
type Present<T> = (reports: ChildResult[]) => { value: T; delivered: readonly ChildResult[] };

interface RetainedChild {
  readonly task: ChildTask;
  readonly handle: string;
  execution: { status: "active"; owner: ChildExecution } | { status: "finished"; report: ExecutionReport };
  collected: boolean;
  wake: boolean;
  joins: number;
}

/** Admission/retention owner. Executions own runtime state; callers get snapshots only. */
export class SessionChildren {
  private readonly children = new Map<string, RetainedChild>();
  private readonly changes = new Set<() => void>();
  private closed = false;
  private nextHandle = randomInt(1, 1_000_000);

  constructor(private readonly supervisor: ChildSupervisor, private readonly available: () => void) {}
  get isClosed(): boolean { return this.closed; }

  private reserved(child: RetainedChild): boolean {
    return child.execution.status === "active" || child.execution.report.cleanup.status === "unconfirmed";
  }

  start(options: StartChild): ChildResult {
    if (this.closed) throw new Error("The parent session is closing; no new children can start.");
    if ([...this.children.values()].filter((child) => this.reserved(child)).length >= MAX_CONCURRENCY) throw new Error(`Too many active or cleanup-unconfirmed children (maximum ${MAX_CONCURRENCY}). Wait for or stop active work; unconfirmed cleanup retains admission.`);
    while (this.children.size >= MAX_RETAINED_RUNS) {
      const oldest = [...this.children.values()].find((child) => !this.reserved(child) && child.collected);
      if (!oldest) throw new Error("Retained child results are unread, running, or cleanup-unconfirmed. Read completed results with wait before starting more children.");
      this.children.delete(oldest.task.id);
    }
    const { wake = true, ...input } = options;
    const task: ChildTask = Object.freeze({ ...input, id: randomUUID(), tools: Object.freeze([...input.tools]),
      excludeTools: input.excludeTools ? Object.freeze([...input.excludeTools]) : undefined });
    // create is effect-free; reserve before start can spawn, publish, or call extensions.
    const owner = this.supervisor.create(task);
    const child: RetainedChild = { task, handle: `sa-${this.nextHandle++}`, execution: { status: "active", owner }, collected: false, wake, joins: 0 };
    this.children.set(task.id, child);
    void owner.done.then((report) => {
      child.execution = { status: "finished", report: structuredClone(report) };
      this.changed();
      this.announce();
    });
    owner.start();
    return this.project(child);
  }

  private changed(): void { for (const change of this.changes) change(); }
  private announce(): void { if (!this.closed) { try { this.available(); } catch { /* Reports remain retrievable. */ } } }

  private lookup(id: string): RetainedChild {
    const child = this.children.get(id) ?? [...this.children.values()].find((child) => child.handle === id);
    if (!child) throw new Error(`Unknown child: ${id}. Handles are session-scoped; completed, collected handles may be evicted at the ${MAX_RETAINED_RUNS}-handle limit. Use subagent status without id to list retained children.`);
    return child;
  }

  private project(child: RetainedChild): ChildResult {
    const execution: ExecutionSnapshot = child.execution.status === "active" ? child.execution.owner.snapshot() : { status: "finished", report: child.execution.report };
    const { task, handle } = child;
    const identity = { id: task.id, handle, label: task.label, prompt: task.prompt, cwd: task.cwd, tools: [...task.tools], model: task.model };
    if (execution.status === "active") return structuredClone({ ...identity, ...execution.facts, phase: execution.phase, state: { status: "running" } });
    const { outcome, stopReason, finishedAt, cleanup, ...facts } = execution.report;
    return structuredClone({ ...identity, ...facts, prompt: truncateOutput(task.prompt, MAX_DIAGNOSTIC_BYTES), cleanup: { ...cleanup },
      cleanupMs: Math.max(0, finishedAt - (facts.taskFinishedAt ?? finishedAt)),
      state: { status: "terminal", outcome, stopReason, finishedAt } });
  }

  private inspect(child: RetainedChild): ChildResult {
    const result = this.project(child);
    if (child.execution.status === "finished" && !child.collected) result.unread = true;
    return result;
  }

  has(id: string): boolean { return this.children.has(id); }
  get(id: string): ChildResult { return this.inspect(this.lookup(id)); }
  list(): ChildResult[] { return [...this.children.values()].map((child) => this.inspect(child)); }

  private availableReport(child: RetainedChild): boolean {
    return child.execution.status === "finished" && !child.collected && child.joins === 0;
  }

  unread(): ChildResult[] {
    if (this.closed) return [];
    return [...this.children.values()].filter((child) => this.availableReport(child)).map((child) => this.project(child));
  }

  unreadCount(): number {
    if (this.closed) return 0;
    return [...this.children.values()].filter((child) => this.availableReport(child)).length;
  }

  hasReadyWake(): boolean {
    if (!this.closed) for (const child of this.children.values()) {
      if (child.wake && this.availableReport(child)) return true;
    }
    return false;
  }

  takeReadyWakes(): string[] {
    const handles: string[] = [];
    if (!this.closed) for (const child of this.children.values()) {
      if (!child.wake || !this.availableReport(child)) continue;
      child.wake = false;
      handles.push(child.handle);
    }
    return handles;
  }

  disarm(id?: string): number {
    let count = 0;
    for (const child of id === undefined ? this.children.values() : [this.lookup(id)]) {
      if (!child.wake || child.collected) continue;
      child.wake = false;
      count++;
    }
    return count;
  }

  pruneCollected(): number {
    let count = 0;
    for (const [id, child] of this.children) {
      if (child.collected && !this.reserved(child)) { this.children.delete(id); count++; }
    }
    return count;
  }

  resumeTarget(handle: string): { sessionFile: string; cwd: string } {
    const child = this.lookup(handle);
    if (child.execution.status === "active") throw new Error(`Child ${child.handle} is still running; use steer or wait before resuming.`);
    if (child.execution.report.cleanup.status === "unconfirmed") throw new Error(`Child ${child.handle} cleanup is unconfirmed; reconcile its process and session ownership before continuing.`);
    if (!child.execution.report.sessionFile) throw new Error(`Child ${child.handle} has no persisted session to resume.`);
    return { sessionFile: child.execution.report.sessionFile, cwd: child.task.cwd };
  }

  async steer(id: string, message: string, signal?: AbortSignal): Promise<ChildResult> {
    const child = this.lookup(id);
    if (child.execution.status !== "active") throw new Error(`Child ${child.handle} is no longer running.`);
    await child.execution.owner.steer(message, signal);
    return this.project(child);
  }

  /** A formatter may omit answer text or throw; neither is a collection receipt. */
  private collect<T>(children: RetainedChild[], present: Present<T>): T {
    const { value, delivered } = present(children.map((child) => this.project(child)));
    const byId = new Map(delivered.map((result) => [result.id, result]));
    for (const child of children) {
      const result = byId.get(child.task.id);
      if (child.execution.status !== "finished" || result?.state.status !== "terminal") continue;
      if (child.execution.report.output && !result.output) continue;
      child.collected = true;
      child.wake = false;
    }
    return value;
  }

  /** A foreground join owns cancellation; ordinary wait never cancels executions. */
  async join<T>(id: string, timeoutMs: number, present: Present<T>, signal?: AbortSignal): Promise<T> {
    const child = this.lookup(id);
    child.joins++;
    let cancelled = false;
    const abort = () => {
      cancelled = true;
      if (child.execution.status === "active") child.execution.owner.cancel();
      this.changed();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await this.until(() => cancelled || child.execution.status === "finished", timeoutMs);
      // Cancellation owns cleanup, even when the foreground budget expires.
      if (cancelled) await this.until(() => child.execution.status === "finished");
      return this.collect([child], present);
    } finally {
      signal?.removeEventListener("abort", abort);
      child.joins--;
      this.announce();
    }
  }

  async stop<T>(id: string, present: Present<T>): Promise<T> {
    const child = this.lookup(id);
    child.joins++;
    try {
      if (child.execution.status === "active") child.execution.owner.cancel();
      await this.until(() => child.execution.status === "finished");
      return this.collect([child], present);
    } finally { child.joins--; this.announce(); }
  }

  async wait<T>(ids: readonly string[], timeoutMs: number, present: Present<T>, signal?: AbortSignal): Promise<T> {
    if (!ids.length) throw new Error("wait requires at least one child id.");
    const selected = [...new Set(ids.map((id) => this.lookup(id)))];
    for (const child of selected) child.joins++;
    try {
      await this.until(() => selected.some((child) => child.execution.status === "finished"), timeoutMs, signal);
      if (signal?.aborted) throw new Error("Wait cancelled; use stop to cancel children.");
      return this.collect(selected, present);
    } finally { for (const child of selected) child.joins--; this.announce(); }
  }

  /** One removable subscription per join, not one promise reaction per child. */
  private until(ready: () => boolean, timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (timer) clearTimeout(timer);
        this.changes.delete(check);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      const check = () => { if (ready()) finish(); };
      const abort = () => finish(new Error("Wait cancelled; use stop to cancel children."));
      if (signal?.aborted) { abort(); return; }
      if (ready()) { finish(); return; }
      this.changes.add(check);
      signal?.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== undefined) { timer = setTimeout(() => finish(), timeoutMs); timer.unref?.(); }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = [...this.children.values()].flatMap((child) => child.execution.status === "active" ? [child.execution.owner] : []);
    for (const owner of active) owner.cancel();
    await Promise.all(active.map((owner) => owner.done));
    this.children.clear();
    // Release pending joins/waits instead of leaving them to their budgets.
    // Set iteration tolerates the deletions check() itself may perform.
    for (const check of this.changes) check();
    this.changes.clear();
  }
}

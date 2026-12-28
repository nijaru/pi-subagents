/** Owns one in-process session from creation through steering, cancellation, and disposal. */
import type { AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { QUIET_WARNING_MS } from "./limits.ts";
import { ChildEvents, type ChildEnd } from "./events.ts";
import { boundedError, finalizeOutput } from "./format.ts";
import type { ChildProgress, ChildResult, ChildTask } from "./types.ts";

export interface AgentSessionLike {
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  prompt(message: string): Promise<void>;
  steer(message: string): Promise<unknown>;
  abort(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

export interface SessionHandle {
  session: AgentSessionLike;
  shutdown?: () => Promise<void>;
  getReply?: () => { value: unknown } | undefined;
  model?: string;
  thinking?: ChildTask["thinking"];
}

export class ChildRun {
  private readonly events = new ChildEvents();
  private readonly readiness = Promise.withResolvers<void>();
  private readonly startedAt = Date.now();
  private lastEventAt = this.startedAt;
  private quiet = false;
  private readonly watchdog = setTimeout(() => {
    if (this.end) return;
    this.quiet = true;
    this.progress();
    try { this.options.onQuiet?.(this.snapshot()); } catch { /* Advisory only. */ }
  }, QUIET_WARNING_MS).unref();
  private startedPrompt = false;
  private end?: ChildEnd;
  private interruption?: ChildProgress & { interruptedAt: number };
  private session?: AgentSessionLike;
  private effectiveModel?: string;
  private effectiveThinking?: ChildTask["thinking"];

  // Install the run in the registry before session creation or progress callbacks.
  readonly done = Promise.resolve().then(() => this.execute());

  constructor(
    private readonly task: ChildTask,
    private readonly handle: string,
    private readonly sessionManager: SessionManager,
    private readonly options: {
      createSession: (task: ChildTask, sessionManager: SessionManager) => Promise<SessionHandle>;
      onQuiet?: (result: ChildResult) => void;
      onProgress?: (result: ChildResult) => void;
    },
  ) {}

  get promptStarted(): boolean { return this.startedPrompt; }
  get resolvedModel(): string | undefined { return this.effectiveModel ?? this.task.model; }

  private metadata() {
    const model = this.events.messageModel ?? this.resolvedModel;
    const thinking = this.effectiveThinking ?? this.task.thinking;
    return {
      id: this.handle, startedAt: this.startedAt, cwd: this.task.cwd, tools: [...this.task.tools],
      ...(this.task.label ? { label: this.task.label } : {}),
      ...(this.task.forked ? { forked: true } : {}),
      ...(this.task.resumedFrom ? { resumedFrom: this.task.resumedFrom } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    };
  }

  get steps() { return this.events.tools.steps; }

  snapshot(): ChildResult {
    const { usageSnapshot } = this.events;
    return {
      ...this.metadata(), status: "running",
      ...this.events.progress,
      ...(this.quiet ? { quietSince: this.lastEventAt } : {}),
      ...(usageSnapshot ? { usage: usageSnapshot } : {}),
    };
  }

  private progress(): void {
    try { this.options.onProgress?.(this.snapshot()); } catch { /* UI failures cannot end child work. */ }
  }

  private async abort(): Promise<void> {
    try { await this.session?.abort(); } catch { /* Still join the prompt and dispose the session. */ }
  }

  private markCancelled(message?: string): void {
    this.interruption ??= { ...this.events.progress, interruptedAt: Date.now() };
    this.end = { kind: "cancelled", message };
  }

  cancel(): void {
    if (this.end) return;
    this.markCancelled();
    this.readiness.resolve();
    void this.abort();
  }

  async steer(message: string, signal?: AbortSignal): Promise<"handled" | "queued" | "sent"> {
    signal?.throwIfAborted();
    if (!this.startedPrompt && !this.end) {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void this.readiness.promise.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        });
      } else {
        await this.readiness.promise;
      }
    }
    signal?.throwIfAborted();
    if (this.end || !this.session) throw new Error("Child is no longer running.");
    const disposition = await this.session.steer(message);
    return disposition === "handled" || disposition === "queued" ? disposition : "sent";
  }

  private fail(error: unknown): void {
    if (this.end && this.end.kind !== "settled") return;
    const message = error instanceof Error ? error.message : String(error);
    this.end = { kind: "failure", message: boundedError(message) || "Child session failed." };
  }

  private handleEvent(event: AgentSessionEvent): void {
    if (!this.startedPrompt && (event.type === "agent_start" || event.type === "turn_start" ||
      (event.type === "message_end" && event.message.role === "assistant"))) {
      this.startedPrompt = true;
      this.readiness.resolve();
    }
    try {
      if (this.end) {
        // Cancellation can precede agent_start, and final billing can follow abort.
        if (event.type === "agent_start") void this.abort();
        if (event.type === "message_end" || event.type === "compaction_end" || event.type === "entry_appended") {
          this.events.accept(event);
        }
        return;
      }
      // Even same-phase deltas and tool output count, without forwarding each one.
      const resumed = this.quiet;
      this.quiet = false;
      this.lastEventAt = Date.now();
      this.watchdog.refresh();
      // An SDK abort can end the assistant message before agent_settled.
      if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "aborted") {
        this.interruption = { ...this.events.progress, interruptedAt: Date.now() };
      }
      if (event.type === "agent_settled" && event.aborted) {
        this.markCancelled("Child aborted.");
        return;
      }
      if (this.events.accept(event, this.lastEventAt) || resumed) this.progress();
    } catch (error) {
      this.fail(error);
      void this.abort();
    }
  }

  private async execute(): Promise<ChildResult> {
    let unsubscribe: (() => void) | undefined;
    let shutdown: SessionHandle["shutdown"];
    let reply: { value: unknown } | undefined;
    try {
      if (!this.end) this.progress();
      if (!this.end) {
        const handle = await this.options.createSession(this.task, this.sessionManager);
        const { session, model, thinking } = handle;
        shutdown = handle.shutdown;
        this.session = session;
        this.effectiveModel = model;
        this.effectiveThinking = thinking;
        if (!this.end) unsubscribe = session.subscribe(event => this.handleEvent(event));
        if (!this.end) {
          await session.prompt(this.task.prompt);
          this.startedPrompt = true;
          reply = handle.getReply?.();
        }
      }
    } catch (error) {
      this.fail(error);
    } finally {
      clearTimeout(this.watchdog);
      this.end ??= { kind: "settled" };
      this.readiness.resolve();
      const session = this.session;
      this.session = undefined;
      try { await shutdown?.(); } catch (error) { this.fail(error); }
      try { unsubscribe?.(); } catch (error) { this.fail(error); }
      try { await session?.dispose(); } catch (error) { this.fail(error); }
    }
    const outcome = this.events.finish(this.end, this.task.schema ? reply ?? null : undefined);
    return {
      ...this.metadata(), status: outcome.status, finishedAt: Date.now(),
      ...(outcome.status === "cancelled" ? this.interruption : undefined),
      ...finalizeOutput(outcome.output, this.handle),
      ...(outcome.error ? { error: boundedError(outcome.error) } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  }
}

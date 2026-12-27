/** Owns one in-process session from creation through steering, cancellation, and disposal. */
import type { AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { ChildEvents, type ChildEnd } from "./events.ts";
import { boundedError, finalizeOutput } from "./format.ts";
import type { ChildResult, ChildTask } from "./types.ts";

export interface AgentSessionLike {
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  prompt(message: string): Promise<void>;
  steer(message: string): Promise<unknown>;
  abort(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

export interface SessionHandle {
  session: AgentSessionLike;
  model?: string;
  thinking?: ChildTask["thinking"];
}

export class ChildRun {
  private readonly events = new ChildEvents();
  private readonly readiness = Promise.withResolvers<void>();
  private readonly startedAt = Date.now();
  private startedPrompt = false;
  private end?: ChildEnd;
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

  snapshot(): ChildResult {
    const { activity, currentTool, usageSnapshot } = this.events;
    return {
      ...this.metadata(), status: "running",
      ...(activity ? { activity } : {}),
      ...(currentTool ? { currentTool } : {}),
      ...(usageSnapshot ? { usage: usageSnapshot } : {}),
    };
  }

  private progress(): void {
    try { this.options.onProgress?.(this.snapshot()); } catch { /* UI failures cannot end child work. */ }
  }

  private async abort(): Promise<void> {
    try { await this.session?.abort(); } catch { /* Still join the prompt and dispose the session. */ }
  }

  cancel(): void {
    if (this.end) return;
    this.end = { kind: "cancelled" };
    this.readiness.resolve();
    void this.abort();
  }

  async steer(message: string, signal?: AbortSignal): Promise<void> {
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
    await this.session.steer(message);
  }

  private fail(error: unknown): void {
    if (this.end && this.end.kind !== "settled") return;
    const message = error instanceof Error ? error.message : String(error);
    this.end = { kind: "failure", message: boundedError(message) || "Child session failed." };
  }

  private handleEvent(event: AgentSessionEvent): void {
    if (this.end) {
      // An abort during SDK input/auth preflight can precede the actual agent run.
      if (event.type === "agent_start") void this.abort();
      return;
    }
    if (event.type === "agent_settled" && event.aborted) {
      this.end = { kind: "cancelled", message: "Child aborted." };
      return;
    }
    try {
      if (this.events.accept(event)) this.progress();
    } catch (error) {
      this.fail(error);
      void this.abort();
    }
  }

  private async execute(): Promise<ChildResult> {
    let unsubscribe: (() => void) | undefined;
    try {
      if (!this.end) this.progress();
      if (!this.end) {
        const { session, model, thinking } = await this.options.createSession(this.task, this.sessionManager);
        this.session = session;
        this.effectiveModel = model;
        this.effectiveThinking = thinking;
        if (!this.end) unsubscribe = session.subscribe(event => this.handleEvent(event));
        if (!this.end) {
          this.startedPrompt = true;
          this.readiness.resolve();
          await session.prompt(this.task.prompt);
        }
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.end ??= { kind: "settled" };
      this.readiness.resolve();
      const session = this.session;
      this.session = undefined;
      try { unsubscribe?.(); } catch (error) { this.fail(error); }
      try { await session?.dispose(); } catch (error) { this.fail(error); }
    }
    const outcome = this.events.finish(this.end);
    return {
      ...this.metadata(), status: outcome.status, finishedAt: Date.now(),
      ...finalizeOutput(outcome.output, this.handle),
      ...(outcome.error ? { error: boundedError(outcome.error) } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  }
}

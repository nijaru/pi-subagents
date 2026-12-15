/** Sole owner of one child RPC process: launch, events, steering, cancellation, cleanup, and final result. */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { ChildEvents, type ChildEnd } from "./events.ts";
import { boundedError, finalizeOutput } from "./format.ts";
import { GUARD_STATUS, STARTUP_TIMEOUT_MS } from "./limits.ts";
import { childEnvironment, getRpcInvocation, type RpcInvocation } from "./launch.ts";
import { ChildRpc, type ChildEvent } from "./rpc.ts";
import type { ChildResult, ChildTask } from "./types.ts";

export interface ChildRun {
  readonly done: Promise<ChildResult>;
  start(): void;
  cancel(): void;
  steer(message: string, signal?: AbortSignal): Promise<void>;
  snapshot(): ChildResult;
}

interface ReadyWaiter {
  resolve(): void;
  reject(error: Error): void;
}

type Phase = "starting" | "submitting" | "running" | "stopping" | "finished";

export interface StartChildOptions {
  startupTimeoutMs?: number;
}

export function createChild(task: ChildTask, handle: string, options: StartChildOptions = {}): ChildRun {
  return new RpcChildRun(task, handle, options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
}

class RpcChildRun implements ChildRun {
  private readonly events = new ChildEvents();
  private readonly completion = Promise.withResolvers<ChildResult>();
  private readonly ended = Promise.withResolvers<undefined>();
  private readonly readyWaiters = new Set<ReadyWaiter>();
  private readonly startedAt = Date.now();
  private phase: Phase = "starting";
  private endInfo?: ChildEnd;
  private child?: ChildProcess;
  private rpc?: ChildRpc;
  private invocation?: RpcInvocation;
  private finalResult?: ChildResult;
  private guardStatus?: string;
  private effectiveModel?: string;
  private effectiveThinking?: ChildTask["thinking"];
  private started = false;

  readonly done = this.completion.promise;

  constructor(
    private readonly task: ChildTask,
    private readonly handle: string,
    private readonly startupTimeoutMs: number,
  ) {}

  start(): void {
    if (this.started) throw new Error("Child execution has already started.");
    this.started = true;
    void this.execute();
  }

  snapshot(): ChildResult {
    if (this.finalResult) return structuredClone(this.finalResult);
    const activity = this.events.activity;
    const currentTool = this.events.currentTool;
    return {
      id: this.handle,
      ...(this.task.label ? { label: this.task.label } : {}),
      status: "running",
      startedAt: this.startedAt,
      ...((this.effectiveModel ?? this.task.model) ? { model: this.effectiveModel ?? this.task.model } : {}),
      ...((this.effectiveThinking ?? this.task.thinking) ? { thinking: this.effectiveThinking ?? this.task.thinking } : {}),
      tools: [...this.task.tools],
      cwd: this.task.cwd,
      ...(activity ? { activity } : {}),
      ...(currentTool ? { currentTool } : {}),
    };
  }

  cancel(): void {
    this.end({ kind: "cancelled" });
  }

  async steer(message: string, signal?: AbortSignal): Promise<void> {
    if (this.phase === "stopping" || this.phase === "finished" || this.endInfo) {
      throw new Error("Child is no longer running.");
    }
    await this.waitReady(signal);
    if (this.phase !== "running" || !this.rpc) throw new Error("Child is no longer running.");
    const response = await this.rpc.request({ type: "steer", message: `Steering instruction:\n\n${message}` }, signal);
    if (response.data?.disposition !== "queued") throw new Error("Child handled steering without queuing it.");
  }

  private waitReady(signal?: AbortSignal): Promise<void> {
    if (this.phase === "running") return Promise.resolve();
    if (this.phase === "stopping" || this.phase === "finished") return Promise.reject(new Error("Child is no longer running."));
    if (signal?.aborted) return Promise.reject(new Error("Steering cancelled; child continues."));
    return new Promise((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve: () => { finish(); resolve(); },
        reject: (error) => { finish(); reject(error); },
      };
      const abort = () => { finish(); reject(new Error("Steering cancelled; child continues.")); };
      const finish = () => {
        this.readyWaiters.delete(waiter);
        signal?.removeEventListener("abort", abort);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.readyWaiters.add(waiter);
    });
  }

  private wakeReady(): void {
    for (const waiter of this.readyWaiters) waiter.resolve();
    this.readyWaiters.clear();
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.end({ kind: "failure", message: boundedError(message) ?? "Child RPC failed." });
  }

  /** First terminal cause wins; later failures/cancellations are ignored. */
  private end(info: ChildEnd): void {
    if (this.phase === "stopping" || this.phase === "finished") return;
    this.phase = "stopping";
    this.endInfo = info;
    this.rpc?.close();
    for (const waiter of this.readyWaiters) waiter.reject(new Error("Child is no longer running."));
    this.readyWaiters.clear();
    this.ended.resolve(undefined);
  }

  private handleEvent(event: ChildEvent): void {
    if (this.phase === "stopping" || this.phase === "finished") return;
    switch (event.type) {
      case "extension_ui_request":
        if (event.method === "setStatus" && event.statusKey === GUARD_STATUS) {
          this.guardStatus = event.statusText;
          return;
        }
        if (["select", "confirm", "input", "editor"].includes(event.method)) {
          this.rpc?.respond({ type: "extension_ui_response", id: event.id, cancelled: true });
        }
        return;
      case "extension_error":
        this.rpc?.diagnostic(`\nChild extension error (${event.event ?? "unknown"}): ${event.error ?? "unknown"}`);
        return;
      case "agent_settled":
        // Extensions may run model work during startup; only our submitted task settles here.
        if (this.phase === "starting") return;
        this.end(event.aborted ? { kind: "cancelled", message: "Child aborted." } : { kind: "settled" });
        return;
    }
    // Startup extension work precedes our prompt and is not task output.
    if (this.phase === "starting") return;
    this.events.accept(event);
  }

  private async initialize(): Promise<void> {
    const invocation = this.invocation = getRpcInvocation(this.task);
    const env = childEnvironment(this.task.id, this.task.cwd, this.task.tools);
    const child = this.child = spawn(invocation.command, invocation.args, {
      cwd: this.task.cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const rpc = this.rpc = new ChildRpc(child, (event) => this.handleEvent(event), (error) => this.fail(error));
    // EOF can arrive without process exit, even before prompt acknowledgment.
    void rpc.drained.then(() => {
      if (!hasExited(child)) this.fail(new Error("Child RPC stdout closed before completion."));
    });
    child.once("error", (error) => this.fail(new Error(`Child RPC process error: ${error.message}`)));
    child.once("exit", (code, signal) => {
      // Buffered terminal events outrank an unexpected-exit diagnosis.
      void drain(rpc).then(() => this.fail(new Error(`Child RPC exited before completion (code=${code ?? "null"} signal=${signal ?? "null"}).`)));
    });
    const stateResponse = await rpc.request({ type: "get_state" }, undefined, this.startupTimeoutMs);
    if (this.phase !== "starting") return;
    if (invocation.configured && this.guardStatus !== "ready") {
      throw new Error(this.guardStatus || "Child tool guard did not confirm readiness.");
    }
    const state = stateResponse.data;
    if (!state?.model) throw new Error("Child has no selected model.");
    const model = `${state.model.provider}/${state.model.id}`;
    if (this.task.model && model !== this.task.model) throw new Error(`Child model ${model} does not match requested ${this.task.model}.`);
    if (this.task.thinking !== undefined && state.thinkingLevel !== this.task.thinking) {
      throw new Error(`Child thinking ${state.thinkingLevel} does not match requested ${this.task.thinking}.`);
    }
    this.effectiveModel = model;
    this.effectiveThinking = (state.thinkingLevel as ChildTask["thinking"]) ?? this.task.thinking;
    this.phase = "submitting";
    const response = await rpc.request({ type: "prompt", message: `Task:\n\n${this.task.prompt}` });
    if (this.phase !== "submitting") return;
    if (response.data?.disposition !== "started") throw new Error("Child did not start the submitted task.");
    this.phase = "running";
    this.wakeReady();
  }

  private async execute(): Promise<void> {
    try {
      await this.initialize();
    } catch (error) {
      this.fail(error);
    }
    await this.ended.promise;
    const child = this.child;
    const rpc = this.rpc;
    rpc?.close();
    const cleanupWarning = await stopProcess(child);
    const outcome = this.events.finish(this.endInfo ?? { kind: "failure", message: "Child ended without a settlement." }, rpc?.diagnostics ?? "");
    if (cleanupWarning) outcome.error = [outcome.error, cleanupWarning].filter(Boolean).join("\n");
    const finalized = finalizeOutput(outcome.output, this.handle);
    const model = this.events.messageModel ?? this.effectiveModel ?? this.task.model;
    const thinking = this.effectiveThinking ?? this.task.thinking;
    const sessionFile = this.invocation?.sessionFile;
    const result: ChildResult = {
      id: this.handle,
      ...(this.task.label ? { label: this.task.label } : {}),
      status: outcome.status,
      output: finalized.output,
      ...(finalized.outputFile ? { outputFile: finalized.outputFile } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(!cleanupWarning && sessionFile && fs.existsSync(sessionFile) ? { sessionFile } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      tools: [...this.task.tools],
      cwd: this.task.cwd,
      startedAt: this.startedAt,
      finishedAt: Date.now(),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
    this.finalResult = result;
    this.phase = "finished";
    this.rpc = undefined;
    this.child = undefined;
    this.completion.resolve(structuredClone(result));
  }
}

function hasExited(child: ChildProcess): boolean {
  return !child.pid || child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); child.off("exit", done); resolve(); };
    const timer = setTimeout(done, timeoutMs);
    child.once("exit", done);
    if (hasExited(child)) done();
  });
}

async function drain(rpc: ChildRpc): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([rpc.drained, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform === "win32") return;
  try { process.kill(-child.pid, signal); }
  catch {
    if (hasExited(child)) return;
    try { child.kill(signal); } catch { /* Already gone. */ }
  }
}

function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function stopProcess(child: ChildProcess | undefined): Promise<string | undefined> {
  if (!child) return;
  try {
    if (!hasExited(child)) {
      // EOF lets the child Pi RPC runtime abort and dispose its own hooks/children.
      try { child.stdin?.end(); } catch { /* Already closed. */ }
      await waitForExit(child, 2_000);
    }
    if (!child.pid) return;
    if (process.platform === "win32") {
      if (hasExited(child)) return;
      const tree = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      tree.once("error", () => {});
      await waitForExit(child, 2_000);
      if (hasExited(child)) return;
    } else {
      // The leader can exit on EOF while its shell or tool processes remain.
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (hasExited(child) && !groupExists(child.pid)) return;
        signalGroup(child, signal);
        const deadline = Date.now() + (signal === "SIGTERM" ? 2_000 : 1_000);
        await waitForExit(child, deadline - Date.now());
        while (groupExists(child.pid) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (hasExited(child) && !groupExists(child.pid)) return;
    }
    return `Could not confirm cleanup of child process group ${child.pid}; check for remaining work before retrying. Resume disabled.`;
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

/** Sole owner of one child RPC process: launch, events, steering, cancellation, cleanup, and final result. */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { ChildEvents, type ChildEnd } from "./events.ts";
import { boundedError, finalizeOutput } from "./format.ts";
import { GUARD_MISSING, GUARD_STATUS, STARTUP_TIMEOUT_MS } from "./limits.ts";
import { childEnvironment, getRpcInvocation } from "./launch.ts";
import { childProfile } from "./params.ts";
import { ChildRpc, type ChildEvent } from "./rpc.ts";
import type { ChildResult, ChildTask } from "./types.ts";

type Phase = "starting" | "submitting" | "running" | "stopping";

export class ChildRun {
  private readonly events = new ChildEvents();
  private readonly ended = Promise.withResolvers<ChildEnd>();
  private readonly readiness = new EventTarget();
  private readonly startedAt = Date.now();
  private phase: Phase = "starting";
  private child?: ChildProcess;
  private rpc?: ChildRpc;
  private sessionFile?: string;
  private guardStatus?: string;
  private effectiveModel?: string;
  private effectiveThinking?: ChildTask["thinking"];

  // The registry installs the handle and join listeners before any process or
  // progress callback can run. A synchronous stop can cancel before spawn.
  readonly done = Promise.resolve().then(() => this.execute());

  constructor(
    private readonly task: ChildTask,
    private readonly handle: string,
    private readonly options: {
      startupTimeoutMs?: number;
      onProgress?: (result: ChildResult) => void;
    } = {},
  ) {
    this.sessionFile = task.resumeFile;
  }

  get resolvedModel(): string | undefined {
    return this.effectiveModel ?? this.task.model;
  }

  private metadata() {
    const model = this.events.messageModel ?? this.effectiveModel ?? this.task.model;
    const thinking = this.effectiveThinking ?? this.task.thinking;
    return {
      id: this.handle, startedAt: this.startedAt, cwd: this.task.cwd, tools: [...this.task.tools],
      ...(this.task.label ? { label: this.task.label } : {}),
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

  cancel(): void {
    this.end({ kind: "cancelled" });
  }

  async steer(message: string, signal?: AbortSignal): Promise<void> {
    if (this.phase === "starting" || this.phase === "submitting") {
      await once(this.readiness, "ready", { signal });
    }
    if (this.phase !== "running" || !this.rpc) throw new Error("Child is no longer running.");
    const response = await this.rpc.request({ type: "steer", message: `Steering instruction:\n\n${message}` }, { signal });
    if (response.data?.disposition !== "queued") throw new Error("Child handled steering without queuing it.");
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.end({ kind: "failure", message: boundedError(message) ?? "Child RPC failed." });
  }

  /** First terminal cause wins; later failures/cancellations are ignored. */
  private end(info: ChildEnd): void {
    if (this.phase === "stopping") return;
    this.phase = "stopping";
    this.rpc?.close();
    this.readiness.dispatchEvent(new Event("ready"));
    this.ended.resolve(info);
  }

  private handleEvent(event: ChildEvent): void {
    if (this.phase === "stopping") return;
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
        if (this.phase !== "running") return;
        this.end(event.aborted ? { kind: "cancelled", message: "Child aborted." } : { kind: "settled" });
        return;
    }
    // Pi can compact or append usage during preflight, but only starts the
    // requested assistant run after emitting the correlated "started" response.
    if (this.phase === "starting") return;
    if (this.phase === "submitting" && event.type !== "entry_appended" && event.type !== "compaction_end") return;
    if (this.events.accept(event)) this.progress();
  }

  private async initialize(): Promise<void> {
    const invocation = getRpcInvocation(this.task, this.handle);
    this.sessionFile = invocation.sessionFile;
    const env = childEnvironment(this.task.id, this.task.cwd, this.task.tools);
    const child = this.child = spawn(invocation.command, invocation.args, {
      cwd: this.task.cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const rpc = this.rpc = new ChildRpc(child, (event) => this.handleEvent(event), (error) => this.fail(error));
    // EOF can arrive without process exit, even before prompt acknowledgment.
    void rpc.drained.then(async () => {
      if (hasExited(child)) return;
      // On Unix, stdout can close just before the exit event. Give the process
      // a moment to report its real code or signal before classifying EOF.
      await waitForExit(child, 50);
      if (!hasExited(child)) this.fail(new Error("Child RPC stdout closed before completion."));
    });
    child.once("error", (error) => this.fail(new Error(`Child RPC process error: ${error.message}`)));
    child.once("exit", (code, signal) => {
      // Buffered terminal events outrank an unexpected-exit diagnosis.
      void drain(rpc).then(() => this.fail(new Error(`Child RPC exited before completion (code=${code ?? "null"} signal=${signal ?? "null"}).`)));
    });
    const stateResponse = await rpc.request({ type: "get_state" }, {
      timeoutMs: this.options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
    });
    if (this.phase !== "starting") return;
    if (invocation.configured && this.guardStatus !== "ready") {
      throw new Error(this.guardStatus
        ? `${this.guardStatus}. Check that these tools load in the child's workspace, not just the parent.`
        : "Child tool guard did not load. Check the child Pi installation and extension errors.");
    }
    const state = stateResponse.data;
    if (!state?.model) throw new Error("Child has no selected model. Specify provider/model-id or configure a default model in Pi.");
    const model = `${state.model.provider}/${state.model.id}`;
    if (this.task.model && model !== this.task.model) {
      throw new Error(`Child selected ${model} instead of ${this.task.model}. Check that the requested provider and model are available in the child configuration.`);
    }
    if (this.task.thinking !== undefined && state.thinkingLevel !== this.task.thinking) {
      throw new Error(`Child thinking ${state.thinkingLevel} does not match requested ${this.task.thinking}.`);
    }
    this.effectiveModel = model;
    this.effectiveThinking = (state.thinkingLevel as ChildTask["thinking"]) ?? this.task.thinking;
    this.phase = "submitting";
    await rpc.request({ type: "prompt", message: `Task:\n\n${this.task.prompt}` }, {
      onSuccess: (response) => {
        if (response.data?.disposition !== "started") {
          this.fail(new Error("Child did not start the submitted task."));
          return;
        }
        this.phase = "running";
        this.readiness.dispatchEvent(new Event("ready"));
      },
    });
  }

  private async execute(): Promise<ChildResult> {
    try {
      if (this.phase === "starting") this.progress();
      if (this.phase === "starting") await this.initialize();
    } catch (error) {
      this.fail(error);
    }
    const end = await this.ended.promise;
    const cleanupWarning = await stopProcess(this.child);
    const outcome = this.events.finish(end, this.rpc?.diagnostics ?? "");
    const guardFailure = this.guardStatus?.startsWith(GUARD_MISSING) ? this.guardStatus : undefined;
    const status = guardFailure && outcome.status === "cancelled" ? "failed" : outcome.status;
    const errorText = guardFailure && (outcome.status === "cancelled" || !outcome.error?.includes(guardFailure))
      ? guardFailure
      : outcome.error;
    const hint = status === "failed" && !this.effectiveModel && errorText &&
      /Error: Model "[^"]+" not found\./.test(errorText) && !childProfile(this.task.tools, this.task.fullConfig, this.task.trustProject).configured
      ? "Read-only children skip extensions. For an extension-provided model, start a new run with fullConfig: true."
      : undefined;
    const error = [errorText, hint, cleanupWarning].filter(Boolean).join("\n");
    const sessionFile = this.sessionFile;
    return {
      ...this.metadata(), status, finishedAt: Date.now(),
      ...finalizeOutput(outcome.output, this.handle),
      ...(error ? { error } : {}),
      ...(!cleanupWarning && sessionFile && fs.existsSync(sessionFile) ? { sessionFile } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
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

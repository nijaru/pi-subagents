/** Orderly process-group shutdown, bounded cleanup, and the POSIX crash guard (death-watchdog.mjs) for protected children. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { addAbortSignal } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function descendantPids(pid: number): number[] | undefined {
  if (process.platform === "win32") return [];
  const snapshot = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 1000 });
  if (snapshot.status !== 0 || typeof snapshot.stdout !== "string") return undefined;
  const children = new Map<number, number[]>();
  let foundRoot = false;
  for (const line of snapshot.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const childPid = Number(match[1]);
    if (childPid === pid) foundRoot = true;
    const parentPid = Number(match[2]);
    if (!Number.isSafeInteger(childPid) || !Number.isSafeInteger(parentPid)) continue;
    const siblings = children.get(parentPid) ?? [];
    siblings.push(childPid);
    children.set(parentPid, siblings);
  }
  if (!foundRoot) return undefined;
  // Iterative with a visited set: a deep or cyclic ppid snapshot (pid reuse
  // during ps) must not overflow the stack or loop before any group kill.
  const result: number[] = [];
  const seen = new Set<number>([pid]);
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length) {
    const childPid = stack.pop()!;
    if (seen.has(childPid)) continue;
    seen.add(childPid);
    result.push(childPid);
    stack.push(...(children.get(childPid) ?? []));
  }
  return result;
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function terminateProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    if (child.pid) {
      // `ChildProcess.kill()` does not include descendants on Windows.
      const tree = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      tree.on("error", () => {});
      tree.unref();
    }
    return;
  }
  try {
    if (child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall through to the direct child. The process may have exited already.
  }
  try {
    child.kill(signal);
  } catch {
    // The close event will produce the final result.
  }
}

/**
 * Spawn a detached watchdog connected to a parent-owned private pipe.
 *
 * The pipe closes however the parent dies, including SIGKILL, and the watchdog
 * then terminates the child's process group. That is the only way a hard parent
 * crash cannot leave a mutating child behind, since no exit handler runs on
 * SIGKILL. Windows needs a native job object for the same effect, so it keeps
 * the graceful-shutdown-only guarantee.
 */
export function spawnDeathWatchdog(child: ChildProcess, command: string): ChildProcess | undefined {
  if (process.platform === "win32" || !child.pid) return undefined;
  const watchdog = spawn(command, [fileURLToPath(new URL("./death-watchdog.mjs", import.meta.url)), String(child.pid)], {
    stdio: ["pipe", "pipe", "pipe"], detached: true, env: {},
  });
  watchdog.stdin?.on("error", () => {});
  watchdog.unref();
  return watchdog;
}

/** Abort only the readiness read. The owner keeps the heartbeat through child cleanup. */
export async function waitForWatchdogReady(watchdog: ChildProcess, signal: AbortSignal): Promise<void> {
  const record = "ready\n";
  let received = "";
  for await (const chunk of addAbortSignal(signal, watchdog.stdout!)) {
    received += chunk.toString();
    if (!record.startsWith(received)) throw new Error("Invalid child RPC watchdog readiness.");
  }
  if (received !== record) throw new Error("Child RPC watchdog closed stdout before readiness.");
}

/** Sweep only the detached root group after its leader exits. */
export async function sweepRootProcessGroup(child: ChildProcess, signal?: AbortSignal): Promise<boolean> {
  if (!child.pid) return true;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const tree = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      tree.once("error", () => resolve());
      tree.once("close", () => resolve());
    });
    await delay(100);
    // Windows has no process-group query equivalent; taskkill is best effort.
    return hasExited(child);
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    // A group containing only newly orphaned zombies can transiently return
    // EPERM on macOS. Only ESRCH confirms absence; otherwise query and wait.
    // Never fall back to a potentially reused direct-child PID here.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  const groupExists = () => processExists(-child.pid!);
  const waitForGroupExit = async (timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!signal?.aborted && groupExists() && Date.now() < deadline) await delay(25);
  };
  // Preserve the previous graceful-cleanup window before forcing the group.
  await waitForGroupExit(5000);
  if (signal?.aborted) return false;
  if (!groupExists()) return true;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  await waitForGroupExit(1000);
  return !signal?.aborted && !groupExists();
}

export function hasExited(child: ChildProcess): boolean {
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

export interface DeathWatchdog { process: ChildProcess; ready: boolean }

/** One cleanup owner; its outer deadline is independent of task/startup timers. */
export async function cleanupChild(child: ChildProcess, watchdog: DeathWatchdog | undefined, orderly: boolean): Promise<{ leaderExited: boolean; error?: string }> {
  const controller = new AbortController();
  // This cleanup transaction owns the snapshot through confirmation. Detached
  // descendants can be reparented when the leader exits, so do not rediscover
  // them only at escalation or forget them immediately after posting SIGKILL.
  const descendants = new Set<number>();
  let observedTree = process.platform === "win32" || !child.pid;
  const remember = () => {
    if (process.platform === "win32" || !child.pid || hasExited(child)) return;
    const snapshot = descendantPids(child.pid);
    if (snapshot === undefined) return;
    observedTree = true;
    for (const pid of snapshot) descendants.add(pid);
  };
  const terminate = (signal: NodeJS.Signals) => {
    remember();
    for (const pid of descendants) {
      try { process.kill(pid, signal); } catch { /* Confirm absence below. */ }
    }
    terminateProcessGroup(child, signal);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      try { terminate("SIGKILL"); } catch { /* Retain unconfirmed ownership below. */ }
      resolve("Child process cleanup exceeded its 16-second deadline.");
    }, 16_000);
  });
  const cleanup = async (): Promise<string | undefined> => {
    if (orderly) {
      // Preserve detached descendants while they still have a discoverable
      // parent, before EOF can make the leader exit and reparent them.
      remember();
      child.stdin?.end();
      await waitForExit(child, 3_000);
    }
    if (!orderly || !hasExited(child)) {
      if (controller.signal.aborted) return;
      terminate("SIGTERM");
      child.stdin?.end();
      await waitForExit(child, 3_000);
      if (controller.signal.aborted) return;
      // Escalate the saved descendant snapshot even if the leader has exited.
      terminate("SIGKILL");
      await waitForExit(child, 1_000);
    }
    if (controller.signal.aborted) return;
    if (orderly) terminate("SIGTERM");
    const groupExited = await sweepRootProcessGroup(child, controller.signal);
    if (!controller.signal.aborted) terminate("SIGKILL");
    if (!groupExited) return "Child process-group cleanup could not be confirmed.";
    const descendantsAlive = () => [...descendants].some(processExists);
    const expiresAt = Date.now() + 1_000;
    while (!controller.signal.aborted && descendantsAlive() && Date.now() < expiresAt) await delay(25);
    if (controller.signal.aborted || descendantsAlive()) return "Child descendant cleanup could not be confirmed.";
    if (!observedTree) return "Child exited before its descendants could be observed; escaped-descendant cleanup is unconfirmed.";
    return hasExited(child) ? undefined : "Child process exit could not be confirmed after cleanup.";
  };
  let error: string | undefined;
  try {
    error = await Promise.race([cleanup(), deadline]);
  } catch (cause) {
    controller.abort();
    try { terminate("SIGKILL"); } catch { /* Best effort; report unconfirmed cleanup. */ }
    await waitForExit(child, 1_000);
    error = `Child process cleanup failed: ${cause instanceof Error ? cause.message : cause}`;
  } finally {
    if (timer) clearTimeout(timer);
    // Only disarm after orderly shutdown/escalation, never before async hooks.
    watchdog?.process.stdin?.end();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  // A guard stuck before installing the EOF handler cannot be retired by EOF.
  if (watchdog && !watchdog.ready && !hasExited(watchdog.process)) {
    watchdog.process.kill("SIGKILL");
    await waitForExit(watchdog.process, 1_000);
    if (!hasExited(watchdog.process)) error ??= "Watchdog exit could not be confirmed after cleanup.";
  }
  return { leaderExited: hasExited(child), ...(error ? { error } : {}) };
}

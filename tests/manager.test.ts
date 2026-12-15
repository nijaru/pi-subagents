import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SubagentManager } from "../extensions/pi-subagents/manager.ts";
import { ChildRun } from "../extensions/pi-subagents/child.ts";
import type { ChildResult } from "../extensions/pi-subagents/types.ts";

const fakeCli = path.resolve(import.meta.dir, "fixtures/fake-child.mjs");

async function withManager(fn: (context: {
  dir: string;
  manager: SubagentManager;
  backgrounds: ChildResult[];
  usages: ChildResult[];
  start: (prompt: string, extra?: Record<string, unknown>) => ReturnType<SubagentManager["start"]>;
}) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-manager-"));
  const saved = { ...process.env };
  process.env.PI_SUBAGENT_CLI = fakeCli;
  process.env.PI_SUBAGENT_SESSION_DIR = path.join(dir, "sessions");
  delete process.env.PI_SUBAGENT_DEPTH;
  const backgrounds: ChildResult[] = [];
  const usages: ChildResult[] = [];
  const manager = new SubagentManager({
    onBackgroundResults: (results) => backgrounds.push(...results),
    onUsage: (result) => usages.push(result),
  });
  const start = (prompt: string, extra: Record<string, unknown> = {}) => manager.start({
    prompt, background: false, cwd: dir, tools: [], model: "fixture/model", ...extra,
  } as any);
  try {
    await fn({ dir, manager, backgrounds, usages, start });
  } finally {
    await manager.close();
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function captureFiles(dir: string): any[] {
  return fs.readdirSync(dir)
    .filter((name) => name.startsWith(".fake-child-") && name.endsWith(".json"))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

test("foreground child runs, returns final text, captures usage, and stays lean", async () => {
  await withManager(async ({ dir, manager, backgrounds, usages, start }) => {
    const started = start("SCENARIO_OK");
    expect(started.snapshot).toMatchObject({ id: started.handle, status: "running" });
    const result = await started.done;
    expect(result).toMatchObject({ id: started.handle, status: "completed", model: "fixture/model" });
    expect(result.output).toContain("OK:");
    expect(result.output).toContain("SCENARIO_OK");
    expect(result.sessionFile).toBeUndefined();
    expect(backgrounds).toEqual([]);
    expect(usages).toHaveLength(1);
    expect(usages[0]!.usage).toMatchObject({ turns: 1, input: 4, output: 2 });
    const capture = captureFiles(dir)[0]!;
    expect(capture.depth).toBe("1");
    expect(capture.args).toEqual(expect.arrayContaining(["--no-extensions", "--no-mcp", "--no-tools", "--no-session", "--model", "fixture/model"]));
    expect(await manager.join(started.handle)).toMatchObject({ status: "completed" });
  });
});

test("background completion calls the notification hook once", async () => {
  await withManager(async ({ manager, backgrounds, usages, start }) => {
    const started = start("SCENARIO_SLOW", { background: true, label: "slow task" });
    expect(started.snapshot.status).toBe("running");
    const deadline = Date.now() + 5_000;
    while (!backgrounds.length && Date.now() < deadline) await Bun.sleep(20);
    expect(backgrounds).toHaveLength(1);
    expect(backgrounds[0]).toMatchObject({ id: started.handle, label: "slow task", status: "completed", output: "SLOW_DONE" });
    expect(usages).toHaveLength(1);
    expect(manager.status(started.handle)[0]).toMatchObject({ status: "completed", output: "SLOW_DONE" });
  });
});

test("failure, incomplete, cancellation, EOF, exit, and malformed output are preserved truthfully", async () => {
  await withManager(async ({ manager, start }) => {
    const run = async (prompt: string) => (await start(prompt).done);

    const failed = await run("SCENARIO_FAIL");
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("Invalid API key");
    expect(failed.error).toContain("Hint:");

    const length = await run("SCENARIO_LENGTH");
    expect(length).toMatchObject({ status: "incomplete", output: "PARTIAL" });
    expect(length.error).toContain("model output limit");

    const aborted = await run("SCENARIO_STREAM_ABORT");
    expect(aborted).toMatchObject({ status: "cancelled", output: "PARTIAL_STREAM" });

    const eof = await run("SCENARIO_EOF");
    expect(eof.status).toBe("failed");
    expect(eof.error).toContain("stdout closed before completion");
    expect(eof.output).toContain("VISIBLE_BEFORE_EOF");

    const exited = await run("SCENARIO_EXIT");
    expect(exited.status).toBe("failed");
    expect(exited.error).toMatch(/exited before completion|stdout closed before completion/);

    const malformed = await run("SCENARIO_MALFORMED");
    expect(malformed.status).toBe("failed");
    expect(malformed.error).toContain("malformed JSON");
    expect(manager.status().length).toBeGreaterThanOrEqual(6);
  });
});

test("send steers a running child", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_STEER");
    const steered = await manager.send(started.handle, "change plan");
    expect(steered.mode).toBe("steered");
    expect(steered.result.status).toBe("running");
    const result = await manager.join(started.handle);
    expect(result.status).toBe("completed");
    expect(result.output).toContain("STEERED:change plan");
  });
});

test("steering can detach during startup and remaining callers wake on stop", async () => {
  await withManager(async ({ start, manager }) => {
    const child = start("SCENARIO_PREFLIGHT");
    const controller = new AbortController();
    const cancelled = manager.send(child.handle, "first", controller.signal);
    const waiting = manager.send(child.handle, "second");
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(manager.status(child.handle)[0]?.status).toBe("running");
    const stopped = manager.stop(child.handle);
    await expect(waiting).rejects.toThrow("no longer running");
    expect((await stopped).status).toBe("cancelled");
  });
});

test("stop cancels a running child and returns its final report; repeat stop is safe", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_STALL");
    expect((await manager.status(started.handle))[0]!.status).toBe("running");
    const stopped = await manager.stop(started.handle);
    expect(stopped.status).toBe("cancelled");
    expect(stopped.error).toContain("cancelled");
    expect(await manager.stop(started.handle)).toMatchObject({ status: "cancelled" });
  });
});

test("persisted child session resumes in the background on send", async () => {
  await withManager(async ({ dir, manager, backgrounds, start }) => {
    const started = start("SCENARIO_OK", { persist: true });
    const first = await started.done;
    expect(first.status).toBe("completed");
    expect(first.sessionFile).toBeDefined();
    expect(fs.existsSync(first.sessionFile!)).toBe(true);

    const resumed = await manager.send(started.handle, "SCENARIO_OK follow-up");
    expect(resumed.mode).toBe("resumed");
    expect(resumed.result).toMatchObject({ id: started.handle, status: "running" });
    const second = await manager.join(started.handle);
    expect(second.status).toBe("completed");
    expect(second.output).toContain("SCENARIO_OK follow-up");
    expect(second.sessionFile).toBe(first.sessionFile);
    const deadline = Date.now() + 5_000;
    while (backgrounds.length < 1 && Date.now() < deadline) await Bun.sleep(20);
    expect(backgrounds).toHaveLength(1);
    expect(backgrounds[0]!.id).toBe(started.handle);
    const captures = captureFiles(dir);
    expect(captures).toHaveLength(2);
    expect(captures.some((capture) => capture.args.includes("--session") && capture.args.includes(first.sessionFile!))).toBe(true);
  });
});

test("send on an unpersisted stopped child explains how to save it", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_OK");
    await started.done;
    await expect(manager.send(started.handle, "next")).rejects.toThrow("persist: true");
    await expect(manager.send("sa-999999", "next")).rejects.toThrow("Unknown child");
  });
});

test("admission caps active children and status/prune manage retained records", async () => {
  await withManager(async ({ manager, start }) => {
    const handles: string[] = [];
    for (let i = 0; i < 4; i++) handles.push(start(`SCENARIO_STALL ${i}`, { background: true }).handle);
    expect(() => start("SCENARIO_OK")).toThrow("maximum 4");
    for (const handle of handles) await manager.stop(handle);
    expect(manager.status()).toHaveLength(4);
    expect(manager.pruneFinished()).toBe(4);
    expect(manager.status()).toEqual([]);
    expect(() => manager.status("sa-missing")).toThrow("Unknown child");
  });
});

test("shutdown cancels active children, skips notifications, and rejects new starts", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    start("SCENARIO_STALL", { background: true });
    start("SCENARIO_STALL", { background: true });
    await manager.close();
    expect(manager.status()).toEqual([]);
    expect(backgrounds).toEqual([]);
    expect(() => start("SCENARIO_OK")).toThrow("closing");
  });
});

test("stopping a background child does not also deliver a duplicate report", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const started = start("SCENARIO_STALL", { background: true });
    const stopped = await manager.stop(started.handle);
    expect(stopped.status).toBe("cancelled");
    await Bun.sleep(50);
    expect(backgrounds).toEqual([]);
  });
});

test("stop claims a completed report before the background batch flushes", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const child = start("SCENARIO_OK", { background: true });
    const result = await child.done;
    expect(await manager.stop(child.handle)).toEqual(result);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(backgrounds).toEqual([]);
  });
});

test("resume returns the pending previous report and only delivers the new run", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const child = start("FIRST", { background: true, persist: true });
    const first = await child.done;
    const resumed = await manager.send(child.handle, "SECOND");
    expect(resumed.previous).toEqual(first);
    const second = await manager.join(child.handle);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(backgrounds).toEqual([second]);
  });
});

test("disarmBackground suppresses pending background delivery without stopping children", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const started = start("SCENARIO_SLOW", { background: true });
    expect(manager.disarmBackground()).toBe(1);
    const result = await manager.join(started.handle);
    expect(result.status).toBe("completed");
    await Bun.sleep(50);
    expect(backgrounds).toEqual([]);
  });
});

test("stop interrupts startup and prompt preflight without waiting for acknowledgment", async () => {
  await withManager(async ({ dir, manager, start }) => {
    process.env.FAKE_CHILD_STARTUP = "hang";
    const startup = start("SCENARIO_OK");
    await Promise.resolve(); // let the child spawn with the hanging startup fixture
    delete process.env.FAKE_CHILD_STARTUP;
    expect((await manager.stop(startup.handle)).status).toBe("cancelled");
    const submitting = start("SCENARIO_PREFLIGHT");
    const deadline = Date.now() + 3_000;
    while (!fs.existsSync(path.join(dir, "preflight")) && Date.now() < deadline) await Bun.sleep(10);
    expect(fs.existsSync(path.join(dir, "preflight"))).toBe(true);
    expect((await manager.stop(submitting.handle)).status).toBe("cancelled");
  });
});

test.skipIf(process.platform === "win32")("cleanup escalates for a surviving process group after leader exit", async () => {
  await withManager(async ({ start }) => {
    const result = await start("SCENARIO_DESCENDANT").done;
    expect(result.status).toBe("completed");
    const pid = Number(result.output);
    expect(pid).toBeGreaterThan(1);
    try {
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
}, 10_000);

test("startup errors fail cleanly and release the admission slot", async () => {
  await withManager(async ({ start }) => {
    process.env.FAKE_CHILD_STARTUP = "error";
    try {
      const failed = await start("SCENARIO_OK").done;
      expect(failed.status).toBe("failed");
      expect(failed.error).toContain("startup exploded");
    } finally {
      delete process.env.FAKE_CHILD_STARTUP;
    }
    const ok = await start("SCENARIO_OK").done;
    expect(ok.status).toBe("completed");
  });
});

test("a startup RPC timeout fails cleanly instead of holding a child forever", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-timeout-"));
  const saved = { ...process.env };
  process.env.PI_SUBAGENT_CLI = fakeCli;
  process.env.PI_SUBAGENT_SESSION_DIR = path.join(dir, "sessions");
  process.env.FAKE_CHILD_STARTUP = "hang";
  try {
    const run = new ChildRun({
      id: "startup-hang", prompt: "never starts", cwd: dir, tools: [], model: "fixture/model",
    }, "sa-timeout", { startupTimeoutMs: 50 });
    const result = await run.done;
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Timed out waiting for child RPC get_state");
  } finally {
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

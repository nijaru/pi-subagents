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
    expect(manager.inspect(started.handle)).toMatchObject({ status: "completed" });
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
    expect(manager.inspect(started.handle)).toMatchObject({ status: "completed", output: "SLOW_DONE" });
  });
});

test("only settlement after prompt acceptance counts, even within one RPC chunk", async () => {
  await withManager(async ({ start }) => {
    for (const scenario of ["OK", "UNRELATED"]) {
      const result = await start(`SCENARIO_BATCH ${scenario}`).done;
      expect(result).toMatchObject({ status: "completed", output: "ANSWER", usage: { turns: 1 } });
    }
    for (const [scenario, error] of [
      ["HANDLED", "did not start"], ["QUEUED", "did not start"],
      ["REJECT", "preflight rejected"], ["NO_ACK", "stdout closed"],
    ] as const) {
      const result = await start(`SCENARIO_BATCH ${scenario}`).done;
      expect(result.status).toBe("failed");
      expect(result.error).toContain(error);
      expect(result.output).not.toContain("ANSWER");
    }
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
    expect(exited.error).toContain("exited before completion (code=3 signal=null)");

    const malformed = await run("SCENARIO_MALFORMED");
    expect(malformed.status).toBe("failed");
    expect(malformed.error).toContain("malformed JSON");
    expect(manager.list().length).toBeGreaterThanOrEqual(6);
  });
});

test("steer targets only the active run", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_STEER");
    const steered = await manager.steer(started.handle, "change plan");
    expect(steered.status).toBe("running");
    const result = await started.done;
    expect(result.status).toBe("completed");
    expect(result.output).toContain("STEERED:change plan");
  });
});

test("steering can detach during startup and remaining callers wake on stop", async () => {
  await withManager(async ({ start, manager }) => {
    const child = start("SCENARIO_PREFLIGHT");
    const controller = new AbortController();
    const cancelled = manager.steer(child.handle, "first", controller.signal);
    const waiting = manager.steer(child.handle, "second");
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(manager.inspect(child.handle).status).toBe("running");
    const stopped = manager.stop(child.handle);
    await expect(waiting).rejects.toThrow("no longer running");
    expect((await stopped).status).toBe("cancelled");
  });
});

test("stop cancels a running child and returns its final report; repeat stop is safe", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_STALL");
    expect(manager.inspect(started.handle).status).toBe("running");
    const stopped = await manager.stop(started.handle);
    expect(stopped.status).toBe("cancelled");
    expect(stopped.error).toContain("cancelled");
    expect(await manager.stop(started.handle)).toMatchObject({ status: "cancelled" });
  });
});

test("resume creates a distinct background run on the saved conversation", async () => {
  await withManager(async ({ dir, manager, backgrounds, start }) => {
    const started = start("SCENARIO_OK", { persist: true });
    const first = await started.done;
    expect(first.status).toBe("completed");
    expect(first.sessionFile).toBeDefined();
    expect(fs.existsSync(first.sessionFile!)).toBe(true);

    const resumed = manager.start({ resume: started.handle, prompt: "SCENARIO_OK follow-up", background: true });
    expect(resumed.handle).not.toBe(started.handle);
    expect(resumed.snapshot).toMatchObject({ resumedFrom: started.handle, status: "running" });
    const second = await resumed.done;
    expect(second.status).toBe("completed");
    expect(second.output).toContain("SCENARIO_OK follow-up");
    expect(second.sessionFile).toBe(first.sessionFile);
    const deadline = Date.now() + 5_000;
    while (backgrounds.length < 1 && Date.now() < deadline) await Bun.sleep(20);
    expect(backgrounds).toHaveLength(1);
    expect(backgrounds[0]!.id).toBe(resumed.handle);
    const captures = captureFiles(dir);
    expect(captures).toHaveLength(2);
    expect(captures.some((capture) => capture.args.includes("--session") && capture.args.includes(first.sessionFile!))).toBe(true);
  });
});

test("resume pins the configured model instead of the provider-reported response model", async () => {
  await withManager(async ({ dir, manager, start }) => {
    const child = start("SCENARIO_ALIAS_MODEL", { model: undefined, persist: true });
    const first = await child.done;
    expect(first.model).toBe("fixture/actual-model");
    expect(first.resumable).toBe(true);
    const next = manager.start({ resume: child.handle, prompt: "SCENARIO_OK follow-up", background: false });
    expect((await next.done).status).toBe("completed");
    const captures = captureFiles(dir);
    expect(captures).toHaveLength(2);
    expect(captures.filter(({ args }) => args.includes("--model"))).toHaveLength(1);
    const resumed = captures.find(({ args }) => args.includes("--session") && args.includes("--model"));
    expect(resumed.args).toEqual(expect.arrayContaining(["--model", "fixture/model"]));
  });
});

test("resume pins the original defaults without reusing one-shot project approval", async () => {
  await withManager(async ({ dir, manager, start }) => {
    const child = start("FIRST", { trustProject: true, persist: true });
    expect((await child.done).resumable).toBe(true);
    const next = manager.start({ resume: child.handle, prompt: "SECOND", background: false });
    expect((await next.done).status).toBe("completed");
    const launches = captureFiles(dir);
    expect(launches.filter(({ args }) => args.includes("--approve"))).toHaveLength(1);
    const resumed = launches.find(({ args }) => !args.includes("--approve"));
    expect(resumed.args).toEqual(expect.arrayContaining(["--extension", "--thinking", "medium"]));
  });
});

test("resume rejects ephemeral children and steering never restarts them", async () => {
  await withManager(async ({ manager, start }) => {
    const started = start("SCENARIO_OK");
    await started.done;
    expect(() => manager.start({ resume: started.handle, prompt: "next", background: false })).toThrow("persist: true");
    await expect(manager.steer(started.handle, "next")).rejects.toThrow("finished");
    await expect(manager.steer("sa-999999", "next")).rejects.toThrow("Unknown child");
  });
});

test("clear drops retained reports and pending background delivery", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const child = start("SCENARIO_OK", { background: true });
    await child.done;
    expect(manager.pruneFinished()).toBe(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Bun.sleep(20);
    expect(backgrounds).toEqual([]);
    expect(manager.list()).toEqual([]);
    expect(() => manager.inspect(child.handle)).toThrow("Unknown child");
  });
});

test("admission caps active children and status/prune manage retained records", async () => {
  await withManager(async ({ manager, start }) => {
    const handles: string[] = [];
    for (let i = 0; i < 4; i++) handles.push(start(`SCENARIO_STALL ${i}`, { background: true }).handle);
    expect(() => start("SCENARIO_OK")).toThrow("maximum 4");
    for (const handle of handles) await manager.stop(handle);
    expect(manager.list()).toHaveLength(4);
    expect(manager.pruneFinished()).toBe(4);
    expect(manager.list()).toEqual([]);
    expect(() => manager.inspect("sa-missing")).toThrow("Unknown child");
  });
});

test("shutdown cancels active children, skips notifications, and rejects new starts", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    start("SCENARIO_STALL", { background: true });
    start("SCENARIO_STALL", { background: true });
    await manager.close();
    expect(manager.list()).toEqual([]);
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

test("a continuation transfers ownership once without overwriting earlier reports", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const child = start("FIRST", { background: true, persist: true });
    const resume = (id: string) => manager.start({ resume: id, prompt: "SECOND", background: false });
    expect(() => resume(child.handle)).toThrow("still running");
    const first = await child.done;
    await expect(manager.steer(child.handle, "unexpected")).rejects.toThrow("finished");
    const next = resume(child.handle);
    expect(() => resume(child.handle)).toThrow(next.handle);
    expect(await manager.stop(child.handle)).toMatchObject({ output: first.output, continuedBy: next.handle });
    const second = await next.done;
    expect(second.output).toContain("SECOND");
    expect(first.resumable).toBe(true);
    expect(manager.inspect(child.handle).output).toBe(first.output);
    expect(manager.inspect(child.handle).resumable).toBeUndefined();
    expect(manager.list().find((row) => row.id === next.handle)?.resumable).toBe(true);
    expect(manager.inspect(next.handle).resumedFrom).toBe(child.handle);
    expect(manager.list().every((row) => !row.output && !row.sessionFile)).toBe(true);
    expect(() => resume(child.handle)).toThrow(next.handle);
    expect((await resume(next.handle).done).sessionFile).toBe(first.sessionFile);
    expect(backgrounds).toEqual([]);
  });
});

test("disarmBackground suppresses pending background delivery without stopping children", async () => {
  await withManager(async ({ manager, backgrounds, start }) => {
    const started = start("SCENARIO_SLOW", { background: true });
    manager.disarmBackground();
    const result = await started.done;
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

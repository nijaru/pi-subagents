import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import extension from "../extensions/pi-subagents/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createWorktrees } from "./fixtures/worktrees.ts";

const directories: string[] = [];
const hosts: any[] = [];
const saved = { ...process.env };
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-rpc-test-"));
  directories.push(dir);
  return dir;
}
function host() {
  let tool: any;
  const commands = new Map<string, any>();
  const handlers = new Map<string, any>();
  const notifications: string[] = [];
  extension({
    registerTool(value: any) { tool = value; },
    registerMessageRenderer() {},
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(name: string, handler: any) { handlers.set(name, handler); },
    getActiveTools() { return ["read", "bash"]; },
    getAllTools(): ReturnType<ExtensionAPI["getAllTools"]> {
      return ["read", "bash", "inactive_tool"].map((name) => ({
        name, description: name, parameters: { type: "object", properties: {} }, exposure: "direct",
        sourceInfo: { path: `fixture:${name}`, source: "sdk", scope: "temporary", origin: "top-level" },
      }));
    },
  } as any);
  const cwd = tempDir();
  const context = {
    cwd, hasUI: false, isIdle: () => false, tools: [{ name: "read" }, { name: "bash" }],
    model: { provider: "parent", id: "model", reasoning: true }, thinkingLevel: "high",
    modelRegistry: { find: (provider: string, id: string) => provider === "fixture" && id === "astra" ? {
      provider, id, reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, xhigh: "xhigh" },
    } : undefined },
    sessionManager: { getBranch: () => [], getSessionFile: (): string | undefined => undefined }, ui: { notify: (message: string) => notifications.push(message) },
  };
  const instance = {
    tool, cwd, commands, notifications, context, handlers,
    execute: (params: any, signal?: AbortSignal) => tool.execute("call", params, signal, undefined, context),
  };
  hosts.push(instance);
  return instance;
}
beforeEach(() => {
  process.env.PI_SUBAGENT_CLI = path.resolve(import.meta.dir, "fixtures/fake-rpc-cli.mjs");
  process.env.PI_SUBAGENT_SESSION_DIR = path.join(tempDir(), "sessions");
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.PI_SUBAGENT_TIMEOUT_MS;
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.handlers.get("session_shutdown")()));
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("RPC-backed subagent tool", () => {
  test("starts a foreground child with a shared structured result envelope", async () => {
    const h = host();
    const value = await h.execute({ command: "run", prompt: "hello", tools: ["read"] });
    const child = value.details.results[0];
    expect(child.state).toMatchObject({ status: "terminal", outcome: "completed" });
    expect(child.output).toBe("done");
    expect(child.model).toBe("parent/model");
    expect(child.thinking).toBe("high");
    expect(child.sessionFile).toBeUndefined();
    expect(child.deadline).toBeUndefined();
    expect(child.usage.input).toBe(2);
    expect(value.isError).toBe(false);
    expect(value.structuredContent).toEqual(value.details);
    const capture = JSON.parse(fs.readFileSync(path.join(fs.realpathSync.native(h.cwd), ".fake-rpc-capture.json"), "utf8"));
    for (const flag of ["--no-extensions", "--no-mcp", "--no-session"]) expect(capture.args).toContain(flag);
    expect(capture.args).not.toContain("--extension");
    expect(capture.args).not.toContain("--exclude-tools");
  });

  test("configured launch still excludes unselected tools", async () => {
    const h = host();
    await h.execute({ command: "run", prompt: "hello", tools: ["read"], fullConfig: true });
    const capture = JSON.parse(fs.readFileSync(path.join(h.cwd, ".fake-rpc-capture.json"), "utf8"));
    expect(capture.args).toContain("--extension");
    expect(capture.args).not.toContain("--no-extensions");
    expect(capture.args).toContain("--exclude-tools");
    const excluded = capture.args[capture.args.indexOf("--exclude-tools") + 1].split(",");
    expect(excluded).toContain("mcp__*");
    expect(excluded).toContain("inactive_tool");
    expect(excluded).toContain("bash");
    expect(excluded).not.toContain("read");
  });

  test("rejects a known invalid model effort before creating a child", async () => {
    const h = host();
    await expect(h.execute({ command: "spawn", prompt: "x", tools: [], model: "fixture/astra", thinking: "medium" })).rejects.toThrow("supported: high, xhigh");
    expect((await h.execute({ command: "status" })).details.results).toEqual([]);
    expect(fs.existsSync(path.join(h.cwd, ".fake-rpc-capture.json"))).toBe(false);
  });

  test("requires a separate worktree for coding but permits same-checkout review", async () => {
    const h = host();
    const { parent } = createWorktrees(tempDir());
    h.context.cwd = parent;
    const start = { command: "run", prompt: "check", tools: ["bash"] };
    await expect(h.execute(start)).rejects.toThrow("require cwd in a separate Git worktree");
    const blocked = await h.execute({ ...start, cwd: parent });
    expect(blocked.details.results[0].errorMessage).toContain("separate from the parent's worktree");
    expect(fs.existsSync(path.join(parent, ".fake-rpc-capture.json"))).toBe(false);
    const review = await h.execute({ ...start, tools: ["read"] });
    expect(review.details.results[0].state.outcome).toBe("completed");
  });

  test("two parent registries cannot launch writers in different directories of the same worktree", async () => {
    const first = host();
    const second = host();
    const { parent, child } = createWorktrees(tempDir());
    first.context.cwd = second.context.cwd = parent;
    const subdir = path.join(child, "src");
    fs.mkdirSync(subdir);
    process.env.GIT_DIR = path.join(parent, ".git");
    process.env.GIT_WORK_TREE = parent;
    const spawned = await first.execute({ command: "spawn", cwd: child, tools: ["bash"], prompt: "SCENARIO=slow" });
    const id = spawned.details.results[0].handle;
    try {
      const marker = path.join(child, ".fake-rpc-prompt");
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await Bun.sleep(20);
      expect(fs.existsSync(marker)).toBe(true);
      const capture = JSON.parse(fs.readFileSync(path.join(child, ".fake-rpc-capture.json"), "utf8"));
      expect(capture.cwd).toBe(fs.realpathSync(child));
      expect(capture.gitDir).toBeUndefined();
      expect(capture.gitWorkTree).toBeUndefined();
      const blocked = await second.execute({ command: "run", cwd: subdir, tools: ["bash"], prompt: "try busy worktree" });
      expect(blocked.details.results[0].errorMessage).toContain("is already owned");
      expect(fs.existsSync(path.join(subdir, ".fake-rpc-capture.json"))).toBe(false);
    } finally { await first.execute({ command: "stop", id }); }
    const later = await second.execute({ command: "run", cwd: subdir, tools: ["bash"], prompt: "worktree released" });
    expect(later.details.results[0].state.outcome).toBe("completed");
  }, 25_000);

  test("invalid resource limits cannot launch children or reserve admission", async () => {
    const h = host();
    for (const options of [{ tools: ["read", "read"] }, { startupTimeoutMs: 0 }, { label: "line\nbreak" }, { prompt: "🙂".repeat(30000) }]) {
      await expect(h.execute({ command: "run", prompt: "x", ...options })).rejects.toThrow();
    }
    expect((await h.execute({ command: "status" })).details.results).toEqual([]);
    expect(fs.existsSync(path.join(h.cwd, ".fake-rpc-capture.json"))).toBe(false);
  });

  test("retains explicit labels across launch, report collection, and status without using them as IDs", async () => {
    const h = host();
    const launched = await h.execute({ command: "run", prompt: "PRIVATE_TASK", label: "  parser review  ", tools: [] });
    const child = launched.details.results[0];
    expect(child.label).toBe("parser review");
    expect(launched.content[0].text).toContain(`${child.handle} [completed] · parser review`);
    for (const command of [{ command: "wait", ids: [child.handle] }, { command: "status", id: child.handle }]) {
      const response = await h.execute(command);
      expect(response.details.results[0].label).toBe("parser review");
      expect(response.content[0].text).toContain("parser review");
    }
    await expect(h.execute({ command: "status", id: "parser review" })).rejects.toThrow("Unknown child");
    const next = await h.execute({ command: "run", prompt: "different task", label: "parser review", tools: [] });
    expect(next.details.results[0].handle).not.toBe(child.handle);
  });

  test("starts in the background, steers, and joins", async () => {
    const h = host();
    const started = await h.execute({ command: "spawn", prompt: "SCENARIO=steer", tools: [] });
    const handle = started.details.results[0].handle;
    expect(started.details.results[0].state.status).toBe("running");
    const steered = await h.execute({ command: "steer", id: handle, message: "focus" });
    expect(steered.details.command).toBe("steer");
    const joined = await h.execute({ command: "wait", ids: [handle], timeoutMs: 5000 });
    expect(joined.details.results[0].output).toBe("steered: Steering instruction:\n\nfocus\n\n[Earlier completed answer]\n\nwaiting for steer");
    expect(joined.details.results[0].state).toMatchObject({ status: "terminal", outcome: "completed" });
  });

  test("resumes an existing child session", async () => {
    const h = host();
    const sessionFile = path.join(tempDir(), "previous.jsonl");
    fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "previous", cwd: h.cwd })}\n`);
    const value = await h.execute({ command: "run", prompt: "continue", tools: [], resume: sessionFile });
    expect(value.details.results[0].sessionFile).toBe(fs.realpathSync.native(sessionFile));
    expect(fs.readFileSync(path.join(h.cwd, ".fake-rpc-capture.json"), "utf8")).toContain("--session");
  });

  test("resumes a retained handle in its original cwd with a new handle", async () => {
    const h = host();
    const childCwd = tempDir();
    const first = (await h.execute({ command: "run", prompt: "first", tools: [], cwd: childCwd, persist: true })).details.results[0];
    // The fake CLI does not persist a transcript; provide its session header.
    fs.writeFileSync(first.sessionFile, `${JSON.stringify({ type: "session", cwd: childCwd })}\n`);
    const second = (await h.execute({ command: "run", prompt: "continue", tools: [], resume: first.handle, thinking: "low" })).details.results[0];
    expect(second).toMatchObject({ cwd: fs.realpathSync.native(childCwd), sessionFile: first.sessionFile, thinking: "low", state: { outcome: "completed" } });
    expect(second.handle).not.toBe(first.handle);
    expect((await h.execute({ command: "status", id: first.handle })).details.results[0].output).toBe("done");
  });

  test("handle resume rejects running and non-persisted children without relaunching", async () => {
    const h = host();
    const running = (await h.execute({ command: "spawn", prompt: "SCENARIO=steer", tools: [] })).details.results[0];
    await expect(h.execute({ command: "run", prompt: "continue", tools: [], resume: running.handle })).rejects.toThrow("still running");
    const finished = (await h.execute({ command: "run", prompt: "first", tools: [], persist: false })).details.results[0];
    await expect(h.execute({ command: "run", prompt: "continue", tools: [], resume: finished.handle })).rejects.toThrow("no persisted session");
    await expect(h.execute({ command: "run", prompt: "continue", tools: [], resume: "sa-0" })).rejects.toThrow("Unknown child");
    expect((await h.execute({ command: "status" })).details.results).toHaveLength(2);
  });

  test("mixed successful and failed reports remain independently readable", async () => {
    const h = host();
    const good = (await h.execute({ command: "run", prompt: "hello", tools: [] })).details.results[0];
    const bad = (await h.execute({ command: "run", prompt: "SCENARIO=fail", tools: [] })).details.results[0];
    const joined = await h.execute({ command: "wait", ids: [good.handle, bad.handle] });
    expect(joined.isError).toBe(true);
    expect(joined.details.results.map((result: any) => result.state.outcome)).toEqual(["completed", "failed"]);
    expect(joined.details.results[0].output).toBe("done");
    expect((await h.execute({ command: "wait", ids: [good.handle] })).isError).toBe(false);
  });

  test("persists a child session when requested", async () => {
    const h = host();
    const sessionDir = path.join(tempDir(), "sessions");
    process.env.PI_SUBAGENT_SESSION_DIR = sessionDir;
    const value = await h.execute({ command: "run", prompt: "hello", tools: [], persist: true });
    expect(value.details.results[0].sessionFile).toContain("sessions");
    expect(value.content[0].text).toContain("session:");
  });

  test("failed persisted task status retains its recovery path and last activity", async () => {
    const h = host();
    process.env.PI_SUBAGENT_SESSION_DIR = path.join(tempDir(), "sessions");
    const failed = await h.execute({ command: "run", prompt: "SCENARIO=activity-hang", tools: ["read"], persist: true, executionTimeoutMs: 150 });
    const child = failed.details.results[0];
    expect(child.state).toMatchObject({ status: "terminal", outcome: "timed_out" });
    expect(child.lastActivityAt).toBeGreaterThan(0);
    expect(child.currentTool).toBeUndefined();
    expect(child.activity).toBeUndefined();
    const status = await h.execute({ command: "status", id: child.handle });
    expect(status.details.results[0]).toMatchObject({ sessionFile: child.sessionFile, lastActivityAt: child.lastActivityAt });
    for (const response of [failed, status]) {
      expect(response.structuredContent).toEqual(response.details);
      expect(response.content[0].text).toContain(`session: ${child.sessionFile}`);
      expect(response.content[0].text).toContain("last activity:");
      expect(response.content[0].text).toContain("execution deadline:");
      expect(JSON.stringify(response)).not.toContain("PRIVATE_");
    }
  });

  test("steering joins the child's startup deadline instead of a separate polling window", async () => {
    const h = host();
    process.env.FAKE_RPC_STARTUP_DELAY = "2800";
    const started = await h.execute({ command: "spawn", prompt: "SCENARIO=steer", tools: [], startupTimeoutMs: 5000 });
    const handle = started.details.results[0].handle;
    try {
      await h.execute({ command: "steer", id: handle, message: "late readiness" });
      const result = await h.execute({ command: "wait", ids: [handle], timeoutMs: 1000 });
      expect(result.details.results[0].output).toContain("late readiness");
    } finally { await h.execute({ command: "stop", id: handle }); }
  });

  test("low-level agent restarts cannot rearm readiness continuations", async () => {
    const h = host();
    h.handlers.get("before_agent_start")?.({}, h.context);
    const started = await h.execute({ command: "spawn", prompt: "hello", tools: [] });
    const id = started.details.results[0].handle;
    try {
      const deadline = Date.now() + 3000;
      let ready = false;
      while (Date.now() < deadline) {
        const status = await h.execute({ command: "status", id });
        if (status.details.results[0].state.status === "terminal") { ready = true; break; }
        await Bun.sleep(10);
      }
      expect(ready).toBe(true);
      const boundary = () => h.handlers.get("agent_before_settle")({ entries: [], outcome: "completed" }, h.context);
      expect(boundary()?.continue).toBe(true);
      // Pi emits agent_start on automatic agent.continue(), without starting a
      // new user/custom-message run. It must not reoffer the same child again.
      h.handlers.get("agent_start")?.({}, h.context);
      expect(boundary()).toBeUndefined();
      h.handlers.get("before_agent_start")?.({}, h.context);
      expect(boundary()).toBeUndefined();
    } finally { await h.execute({ command: "stop", id }); }
  });

  test("relative resumes use the parent cwd and cannot target its active session", async () => {
    const h = host();
    const file = path.join(h.cwd, "parent.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ type: "session", cwd: h.cwd })}\n`);
    h.context.sessionManager.getSessionFile = () => file;
    await expect(h.execute({ command: "run", prompt: "x", tools: [], resume: "parent.jsonl" })).rejects.toThrow("active parent session");
    h.context.sessionManager.getSessionFile = () => undefined;
    const resumed = await h.execute({ command: "run", prompt: "x", tools: [], resume: "parent.jsonl" });
    expect(resumed.details.results[0].state.outcome).toBe("completed");
    expect(resumed.details.results[0].sessionFile).toBe(fs.realpathSync.native(file));
  });

  test("rejects obsolete fields and nested delegation before launch", async () => {
    const h = host();
    await expect(h.execute({ command: "run", prompt: "x", agent: "legacy" })).rejects.toThrow("Invalid subagent parameters");
    await expect(h.execute({ command: "run", prompt: "x", tools: ["subagent"] })).rejects.toThrow("leaves");
    process.env.PI_SUBAGENT_DEPTH = "1";
    await expect(h.execute({ command: "run", prompt: "x", tools: [] })).rejects.toThrow("nested subagent");
    expect(fs.existsSync(path.join(h.cwd, ".fake-rpc-capture.json"))).toBe(false);
  });

  test("wait model text adds continuation guidance only while children remain", async () => {
    const h = host();
    const completed = await h.execute({ command: "run", prompt: "hello", tools: [] });
    const handle = completed.details.results[0].handle;
    const settled = await h.execute({ command: "wait", ids: [handle] });
    expect(settled.details.waitExpired).toBe(false);
    expect(settled.content[0].text).not.toContain("wait_expired");
    expect(settled.content[0].text).not.toContain("Wait again only");
    const running = await h.execute({ command: "spawn", prompt: "SCENARIO=steer", tools: [] });
    const runningHandle = running.details.results[0].handle;
    try {
      const mixed = await h.execute({ command: "wait", ids: [handle, runningHandle] });
      expect(mixed.details.waitExpired).toBe(false);
      expect(mixed.content[0].text.match(/Wait again only on remaining ids/g)).toHaveLength(1);
      const expired = await h.execute({ command: "wait", ids: [runningHandle], timeoutMs: 1 });
      expect(expired.details.waitExpired).toBe(true);
      expect(expired.content[0].text).toContain("Wait budget expired");
      expect(expired.content[0].text.match(/Wait again only on remaining ids/g)).toHaveLength(1);
    } finally {
      await h.execute({ command: "stop", id: runningHandle });
    }
  });

  test("/subagents lists retained handles, omits zero-unread decoration, and clears", async () => {
    const h = host();
    await h.execute({ command: "run", prompt: "hello", tools: [] });
    const command = h.commands.get("subagents");
    const run = (args: string) => {
      command.handler(args, { ui: { notify: (message: string) => h.notifications.push(message) } });
      return h.notifications.at(-1);
    };
    const listed = run("");
    expect(listed).toContain("1 retained");
    expect(listed).not.toContain("unread");
    expect(listed).not.toContain("inbox");
    for (const alias of ["status", "prune"]) expect(run(alias)).toBe("Usage: /subagents [clear | disarm [id]]");
    expect(run("clear")).toContain("Cleared 1 read child handle");
    const running = await h.execute({ command: "spawn", prompt: "SCENARIO=steer", tools: [] });
    try {
      expect(run("")).toContain(running.details.results[0].handle);
      expect(run(`disarm ${running.details.results[0].handle}`)).toBe("Disarmed 1 child wake. Children keep running.");
      expect(run("disarm")).toBe("Disarmed 0 child wakes. Children keep running.");
    } finally {
      await h.execute({ command: "stop", id: running.details.results[0].handle });
    }
  });
});

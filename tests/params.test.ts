import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Check } from "typebox/value";
import { childProfile, ControlParamsSchema, selectTools, resolveCwd, SubagentParamsSchema, validateControl, validateSubagent } from "../extensions/pi-subagents/params.ts";
import { canonicalSession, childEnvironment, excludedChildTools, getRpcInvocation, isChildProcess, MCP_RESOURCE_TOOLS } from "../extensions/pi-subagents/launch.ts";
import subagentGuard from "../extensions/pi-subagents/guard.ts";
import { TOOLS_ENV } from "../extensions/pi-subagents/limits.ts";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-test-"));
}

function withEnv(patch: Record<string, string | undefined>, fn: () => void) {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, patch);
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete process.env[key];
    fn();
  } finally {
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  }
}

test("subagent schema accepts minimal params and rejects invalid ones", () => {
  expect(Check(SubagentParamsSchema, { prompt: "do it" })).toBe(true);
  expect(Check(SubagentParamsSchema, {})).toBe(false);
  expect(Check(ControlParamsSchema, { action: "status" })).toBe(true);
  expect(Check(ControlParamsSchema, { action: "stop", id: "sa-1" })).toBe(true);

  validateSubagent({ prompt: "do it" });
  expect(() => validateSubagent({ prompt: "   " })).toThrow("prompt must not be blank.");
  expect(() => validateSubagent({ prompt: "x".repeat(101 * 1024) })).toThrow("at most 102400 bytes");
  expect(() => validateSubagent({ prompt: "ok", label: "two\nlines" })).toThrow("one line");
  expect(() => validateSubagent({ prompt: "ok", label: "   " })).toThrow("label must not be blank.");
  expect(() => validateSubagent({ prompt: "ok", model: "not-a-model" })).toThrow("provider/model-id");
  expect(() => validateSubagent({ prompt: "ok", tools: ["read", "read"] })).toThrow("unique");
  expect(() => validateSubagent({ prompt: "ok", tools: ["bad tool"] })).toThrow("Invalid tool name");
  expect(() => validateSubagent({ prompt: "ok", tools: Array.from({ length: 65 }, (_, i) => `t${i}`) })).toThrow("at most 64");
  expect(() => validateSubagent({ prompt: "ok", cwd: "  " })).toThrow("cwd must not be blank");
});

test("resume accepts a saved handle, not paths or launch overrides", () => {
  validateSubagent({ prompt: "continue", resume: "sa-1", background: true, label: "follow-up" });
  expect(() => validateSubagent({ prompt: "continue", resume: "/tmp/session.jsonl" })).toThrow("handle");
  expect(() => validateSubagent({ prompt: "continue", resume: "sa-1", tools: [] })).toThrow("omit tools");
  expect(() => validateSubagent({ prompt: "continue", resume: "sa-1", model: "p/m", tools: [], persist: false, fullConfig: true }))
    .toThrow("omit tools, model, persist, fullConfig. Use {resume, prompt}");
  expect(Check(ControlParamsSchema, { action: "send", id: "sa-1", message: "x" })).toBe(false);
});

test("control validation enforces action-specific fields", () => {
  validateControl({ action: "status" });
  validateControl({ action: "status", id: "sa-1" });
  validateControl({ action: "steer", id: "sa-1", message: "next" });
  validateControl({ action: "stop", id: "sa-1" });
  expect(() => validateControl({ action: "status", message: "x" })).toThrow("only accepted by steer");
  expect(() => validateControl({ action: "status", id: "   " })).toThrow("id must not be blank");
  expect(() => validateControl({ action: "steer", id: "sa-1" })).toThrow("non-blank message");
  expect(() => validateControl({ action: "steer", id: "sa-1", message: "  " })).toThrow("non-blank message");
  expect(() => validateControl({ action: "steer", message: "x" })).toThrow("requires id");
  expect(() => validateControl({ action: "stop", id: "sa-1", message: "x" })).toThrow("only accepted by steer");
  expect(() => validateControl({ action: "stop" })).toThrow("requires id");
});

test("tool selection defaults to active read tools and rejects delegation", () => {
  expect(selectTools(undefined, ["read", "bash", "grep", "find", "ls"], [])).toEqual(["read", "grep", "find", "ls"]);
  expect(selectTools(undefined, ["read"], [])).toEqual(["read"]);
  expect(selectTools([], ["read"], [])).toEqual([]);
  expect(selectTools(["read", "custom"], ["read"], ["custom"])).toEqual(["read", "custom"]);
  expect(() => selectTools(undefined, ["bash"], [])).toThrow("No default child tools");
  expect(() => selectTools(["subagent"], ["subagent"], [])).toThrow("Children are leaves");
  expect(() => selectTools(["subagent_control"], ["subagent_control"], [])).toThrow("Children are leaves");
  expect(() => selectTools(["missing"], ["read"], [])).toThrow("must be active or callable");
});

test("omission filters read tools but an explicit list must be available in full", () => {
  const active = ["read", "bash", "edit", "write"];
  expect(selectTools(undefined, active, [])).toEqual(["read"]);
  expect(() => selectTools(["read", "grep", "find", "ls"], active, [])).toThrow(
    "grep, find, ls. Omit tools to use this parent's read-only defaults: read.",
  );
  expect(() => selectTools(["grep"], ["bash"], [])).toThrow(/parent: grep\.$/);
});

test("child profile selects lean for read-only built-ins and configured otherwise", () => {
  expect(childProfile(["read", "grep"]).configured).toBe(false);
  expect(childProfile(["read", "bash"]).configured).toBe(true);
  expect(childProfile(["read"], false, true).configured).toBe(true);
  expect(childProfile(["read"], true).configured).toBe(true);
});

test("resolveCwd resolves relative directories and rejects invalid paths", () => {
  const dir = tempDir();
  try {
    const nested = path.join(dir, "nested");
    fs.mkdirSync(nested);
    expect(resolveCwd(dir, "nested")).toBe(fs.realpathSync.native(nested));
    expect(resolveCwd(dir, undefined)).toBe(fs.realpathSync.native(dir));
    expect(() => resolveCwd(dir, "missing")).toThrow("does not exist");
    expect(() => resolveCwd(dir, "nested/../nested/../nested")).not.toThrow();
    fs.writeFileSync(path.join(dir, "file"), "x");
    expect(() => resolveCwd(dir, "file")).toThrow("not a directory");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("launch builds lean and configured invocations", () => {
  const dir = tempDir();
  const cli = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(cli, "");
  try {
    withEnv({ PI_SUBAGENT_CLI: cli, PI_SUBAGENT_SESSION_DIR: path.join(dir, "sessions") }, () => {
      const lean = getRpcInvocation({ id: "run-1", prompt: "p", cwd: dir, tools: ["read"], model: "fixture/model", thinking: "low" });
      expect(lean.command).toMatch(/node/);
      expect(lean.args).toContain(cli);
      expect(lean.args).toContain("--mode");
      expect(lean.args).toContain("--no-extensions");
      expect(lean.args).toContain("--no-mcp");
      expect(lean.args).toContain("--no-session");
      expect(lean.args).toEqual(expect.arrayContaining(["--tools", "read", "--model", "fixture/model", "--thinking", "low"]));
      expect(lean.sessionFile).toBeUndefined();

      const configured = getRpcInvocation({ id: "run-2", prompt: "p", cwd: dir, tools: ["read", "bash"], trustProject: true });
      expect(configured.args).toContain("--extension");
      expect(configured.args).toContain("--approve");
      expect(configured.args).not.toContain("--no-extensions");
      const excludeIndex = configured.args.indexOf("--exclude-tools");
      const excluded = configured.args[excludeIndex + 1]!.split(",");
      expect(excluded).toEqual(expect.arrayContaining(["subagent", "subagent_control", "mcp__*", ...MCP_RESOURCE_TOOLS]));
      expect(excluded).not.toContain("read");

      const mcp = getRpcInvocation({ id: "run-3", prompt: "p", cwd: dir, tools: ["mcp__server__tool"] });
      const mcpExcluded = mcp.args[mcp.args.indexOf("--exclude-tools") + 1]!.split(",");
      expect(mcpExcluded).toContain("subagent");
      expect(mcpExcluded).not.toContain("mcp__*");
      expect(mcp.args).toContain("--tools");

      const persisted = getRpcInvocation({ id: "run-4", prompt: "p", cwd: dir, tools: [], persist: true });
      expect(persisted.sessionFile).toBeDefined();
      expect(fs.existsSync(path.dirname(persisted.sessionFile!))).toBe(true);
      expect(persisted.args).toEqual(expect.arrayContaining(["--session", persisted.sessionFile, "--no-tools"]));
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("resume validates the saved session workspace", () => {
  const dir = tempDir();
  const other = tempDir();
  const cli = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(cli, "");
  const session = path.join(dir, "session.jsonl");
  fs.writeFileSync(session, JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }) + "\n");
  try {
    withEnv({ PI_SUBAGENT_CLI: cli }, () => {
      const resumed = getRpcInvocation({ id: "run-5", prompt: "p", cwd: dir, tools: [], resumeFile: session });
      expect(resumed.sessionFile).toBe(canonicalSession(session));
      expect(resumed.args).toEqual(expect.arrayContaining(["--session", resumed.sessionFile]));
      expect(() => getRpcInvocation({ id: "run-6", prompt: "p", cwd: other, tools: [], resumeFile: session })).toThrow("does not match requested cwd");
      expect(() => getRpcInvocation({ id: "run-7", prompt: "p", cwd: dir, tools: [], resumeFile: path.join(dir, "missing.jsonl") })).toThrow("does not exist");
      expect(() => getRpcInvocation({ id: "run-8", prompt: "p", cwd: dir, tools: [], resumeFile: dir })).toThrow("regular file");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("child environment replaces parent session identity and carries allowlist", () => {
  withEnv({ PI_SESSION_ID: "parent", PI_INTERCOM_SESSION_ID: "intercom", KEEP_ME: "yes", PI_SUBAGENT_DEPTH: "0" }, () => {
    const env = childEnvironment("child-run", "/tmp/work", ["read", "bash"]);
    expect(env.PI_SUBAGENT_DEPTH).toBe("1");
    expect(env.PI_SUBAGENT_RUN_ID).toBe("child-run");
    expect(env.PI_SUBAGENT_TOOLS).toBe('["read","bash"]');
    expect(env.KEEP_ME).toBe("yes");
    expect(env.PI_SESSION_ID).toBeUndefined();
    expect(env.PI_INTERCOM_SESSION_ID).toBeUndefined();
    expect(env.PWD).toBe("/tmp/work");
  });
  expect(isChildProcess()).toBe(false);
  withEnv({ PI_SUBAGENT_DEPTH: "1" }, () => expect(isChildProcess()).toBe(true));
  withEnv({ PI_SUBAGENT_DEPTH: "" }, () => expect(isChildProcess()).toBe(false));
  withEnv({ PI_SUBAGENT_DEPTH: "  " }, () => expect(isChildProcess()).toBe(false));
});

test("guard accepts callable tools and waits only for selected MCP namespaces", async () => {
  const saved = process.env[TOOLS_ENV];
  const tools: Array<{ name: string; exposure?: string }> = [{ name: "codemode", exposure: "codemode" }];
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const statuses: string[] = [];
  const aborts: number[] = [];
  const ctx = { ui: { setStatus: (_key: string, text: string) => statuses.push(text) }, abort: () => aborts.push(1) };
  try {
    process.env[TOOLS_ENV] = JSON.stringify(["codemode", "mcp__docs__search"]);
    subagentGuard({
      getAllTools: () => tools,
      getActiveTools: () => [],
      getPendingNamespaces: () => [
        { namespace: { name: "mcp__other" }, ready: new Promise(() => {}) },
        { namespace: { name: "mcp__docs" }, ready: Promise.resolve().then(() => tools.push({ name: "mcp__docs__search", exposure: "deferred" })) },
      ],
      on: (event: string, handler: any) => { handlers.set(event, handler); return () => {}; },
    } as any);
    handlers.get("session_start")!({}, ctx);
    expect(statuses.at(-1)).toBe("ready");
    await handlers.get("agent_start")!({}, ctx);
    expect(aborts).toEqual([]);
    expect(statuses.at(-1)).toBe("ready");
  } finally {
    if (saved === undefined) delete process.env[TOOLS_ENV];
    else process.env[TOOLS_ENV] = saved;
  }
});

test("guard reports missing configured tools at startup instead of deferring them", () => {
  const saved = process.env[TOOLS_ENV];
  const statuses: string[] = [];
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  try {
    process.env[TOOLS_ENV] = JSON.stringify(["parent_only", "mcp__docs__search"]);
    subagentGuard({
      getAllTools: () => [{ name: "mcp__docs__search", exposure: "hidden" }],
      getActiveTools: () => [],
      on: (event: string, handler: any) => { handlers.set(event, handler); return () => {}; },
    } as any);
    handlers.get("session_start")!({}, { ui: { setStatus: (_key: string, text: string) => statuses.push(text) } });
    expect(statuses.at(-1)).toBe("Missing child tools: parent_only");
  } finally {
    if (saved === undefined) delete process.env[TOOLS_ENV];
    else process.env[TOOLS_ENV] = saved;
  }
});

test("guard blocks tools outside the requested allowlist", () => {
  let handler: ((event: { toolName: string }) => unknown) | undefined;
  const saved = process.env[TOOLS_ENV];
  process.env[TOOLS_ENV] = JSON.stringify(["read", "grep"]);
  try {
    subagentGuard({ on: (event: string, callback: (event: { toolName: string }) => unknown) => {
      if (event === "tool_call") handler = callback;
      return () => {};
    } } as any);
    expect(handler?.({ toolName: "read" })).toBeUndefined();
    expect(handler?.({ toolName: "bash" })).toEqual({ block: true, reason: expect.stringContaining("allowlist") });
  } finally {
    if (saved === undefined) delete process.env[TOOLS_ENV];
    else process.env[TOOLS_ENV] = saved;
  }
});

test("excludedChildTools excludes delegation and unselected MCP reach", () => {
  expect(excludedChildTools(["read"])).toEqual(expect.arrayContaining(["subagent", "subagent_control", "mcp__*", ...MCP_RESOURCE_TOOLS]));
  expect(excludedChildTools(["read", "mcp__s__t"])).toEqual(["subagent", "subagent_control"]);
});

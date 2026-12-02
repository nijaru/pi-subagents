import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChild, type ExecutionUpdate, type ExecutionControl } from "./fixtures/run-child.ts";
import { realRpcFixture } from "./fixtures/real-rpc.ts";

// Each test starts the installed CLI, not an SDK bootstrap or fake RPC process.
test("real RPC child executes a tool and reports usage", async () => {
  using f = realRpcFixture((body) => body.messages.some((message: any) => message.role === "tool")
    ? { content: "FILE_SENTINEL" }
    : { reasoning_content: "PRIVATE_REASONING", tool_calls: [{ index: 0, id: "read_call", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] });
  fs.writeFileSync(path.join(f.dir, "fixture.txt"), "SENTINEL_CONTENT");
  const updates: ExecutionUpdate[] = [];
  const result = await runChild({
    task: {
      id: "real-run", prompt: "Read fixture.txt and report its content.", cwd: f.dir,
      tools: ["read"], model: "fixture/model", thinking: "off", executionTimeoutMs: 20_000,
    },
    signal: new AbortController().signal,
    onUpdate: (data) => updates.push(data),
  });
  expect(result.outcome).toBe("completed");
  expect(result.output).toContain("FILE_SENTINEL");
  const reasoning = updates.find((data) => data.activity === "thinking");
  expect(reasoning).toBeDefined();
  expect(reasoning!.output).toBeFalsy();
  expect(updates.some((data) => data.activity === "tool" && data.currentTool === "read")).toBe(true);
  expect(updates.some((data) => data.activity === "text" && !data.currentTool)).toBe(true);
  expect(result.lastActivityAt).toBeGreaterThanOrEqual(reasoning!.lastActivityAt!);
  expect(result.activity).toBeUndefined();
  expect(result.currentTool).toBeUndefined();
  for (const secret of ["PRIVATE_REASONING", "fixture.txt", "SENTINEL_CONTENT"]) expect(JSON.stringify(updates)).not.toContain(secret);
  expect(result.usage).toMatchObject({ turns: 2, input: 34, output: 8, totalTokens: 42 });
  expect(f.requests).toHaveLength(2);
  expect(f.requests[0].tools.map((tool: any) => tool.function.name)).toEqual(["read"]);
  expect(JSON.stringify(f.requests[0].messages)).toContain("Read fixture.txt");
  expect(JSON.stringify(f.requests[1].messages)).toContain("SENTINEL_CONTENT");
}, 30_000);

test.each([undefined, 2_000, 50])("task preflight follows execution policy, not the control acknowledgment timer (limit=%s)", async (executionTimeoutMs) => {
  using f = realRpcFixture(() => ({ content: "PREFLIGHT_FINISHED" }));
  const extension = path.join(f.dir, "slow-preflight.ts");
  fs.writeFileSync(extension, `
    import { setTimeout as delay } from "node:timers/promises";
    export default (pi: any) => pi.on("before_agent_start", async () => { await delay(250); });
  `);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  const original = globalThis.setTimeout;
  const abort = new AbortController();
  try {
    // Accelerate only the parent's ordinary 30-second RPC acknowledgment timer.
    // The real child preflight, startup budget, and execution policy stay real.
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      if (args[1] === 30_000) args[1] = 50;
      return original(...args);
    }) as typeof setTimeout;
    const result = await runChild({
      task: { id: "preflight", prompt: "Report the answer.", cwd: f.dir, tools: [], model: "fixture/model", fullConfig: true, startupTimeoutMs: 20_000, executionTimeoutMs },
      signal: abort.signal,
    });
    expect(result.cleanup.status).toBe("confirmed");
    if (executionTimeoutMs === 50) {
      expect(result).toMatchObject({ outcome: "timed_out", errorKind: "deadline", timeoutPhase: "execution" });
      expect(f.requests).toHaveLength(0);
    } else {
      expect(result.outcome).toBe("completed");
      expect(result.output).toBe("PREFLIGHT_FINISHED");
      expect(f.requests).toHaveLength(1);
    }
    if (executionTimeoutMs === undefined) expect(result.deadline).toBeUndefined();
    else expect(result.deadline?.phase).toBe("execution");
  } finally {
    globalThis.setTimeout = original;
    abort.abort();
  }
}, 30_000);

test("missing tools exhaust startup without submitting model work", async () => {
  using f = realRpcFixture();
  const result = await runChild({
    task: {
      id: "missing-tool", prompt: "must not run", cwd: f.dir,
      tools: ["definitely_missing"], model: "fixture/model", executionTimeoutMs: 5_000, startupTimeoutMs: 1_000,
    },
    signal: new AbortController().signal,
  });
  expect(result).toMatchObject({ outcome: "timed_out", errorKind: "deadline", timeoutPhase: "startup" });
  expect(f.requests).toEqual([]);
}, 20_000);

test("opt-in persisted sessions recover failed history only in the original workspace", async () => {
  using f = realRpcFixture((body) => ({ content: JSON.stringify(body.messages).includes("SECOND_MARKER") ? "OK" : "" }));
  const run = runChild;
  const first = await run({
    task: { id: "persisted", prompt: "FIRST_MARKER", cwd: f.dir, tools: [], model: "fixture/model", persist: true, executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(first.outcome).toBe("failed");
  expect(first.sessionFile).toBeDefined();
  expect(fs.existsSync(first.sessionFile!)).toBe(true);
  const other = path.join(f.dir, "other");
  fs.mkdirSync(other);
  const rejected = await run({
    task: { id: "wrong-cwd", prompt: "must not run", cwd: other, tools: [], model: "fixture/model", resume: first.sessionFile },
    signal: new AbortController().signal,
  });
  expect(rejected).toMatchObject({ outcome: "failed", errorKind: "startup" });
  expect(rejected.errorMessage).toContain("does not match requested cwd");
  const second = await run({
    task: { id: "resumed", prompt: "SECOND_MARKER", cwd: f.dir, tools: [], model: "fixture/model", resume: first.sessionFile, executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(second.outcome).toBe("completed");
  expect(second.sessionFile).toBe(first.sessionFile);
  expect(f.requests).toHaveLength(2);
  expect(JSON.stringify(f.requests[1].messages)).toContain("FIRST_MARKER");
  expect(JSON.stringify(f.requests[1].messages)).toContain("SECOND_MARKER");
  expect(JSON.stringify(f.requests[1].messages)).not.toContain("subagent-probe");
}, 30_000);

test("a saved high-effort session continues at explicitly requested low effort", async () => {
  using f = realRpcFixture(() => ({ content: "OK" }));
  const modelFile = path.join(f.dir, "models.json");
  const models = JSON.parse(fs.readFileSync(modelFile, "utf8"));
  models.providers.fixture.models[0].reasoning = true;
  fs.writeFileSync(modelFile, JSON.stringify(models));
  // Exercise a real startup override, not just a session whose CLI flags already win.
  const extension = path.join(f.dir, "startup-effort.ts");
  fs.writeFileSync(extension, 'export default (pi: any) => pi.on("session_start", () => pi.setThinkingLevel("high"));');
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  const run = runChild;
  const first = await run({
    task: { id: "effort-high", prompt: "First task", cwd: f.dir, tools: [], model: "fixture/model", thinking: "high", strictThinking: true, fullConfig: true, persist: true, executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(first).toMatchObject({ outcome: "completed", thinking: "high" });
  const second = await run({
    task: { id: "effort-low", prompt: "Continue", cwd: f.dir, tools: [], model: "fixture/model", thinking: "low", strictThinking: true, fullConfig: true, resume: first.sessionFile, executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(second).toMatchObject({ outcome: "completed", thinking: "low", sessionFile: first.sessionFile });
  expect(f.requests.map((body) => body.reasoning_effort)).toEqual(["high", "low"]);
}, 30_000);

test("steering preserves a completed review alongside its follow-up through real Pi", async () => {
  const firstRequest = Promise.withResolvers<void>();
  const release = Promise.withResolvers<{ content: string }>();
  using f = realRpcFixture(() => {
    if (f.requests.length === 1) { firstRequest.resolve(); return release.promise; }
    return { content: "FOLLOW_UP" };
  });
  const ready = Promise.withResolvers<ExecutionControl>();
  const controller = new AbortController();
  const pending = runChild({
    task: { id: "steered-report", prompt: "Review", cwd: f.dir, tools: [], model: "fixture/model", executionTimeoutMs: 10_000 },
    signal: controller.signal, onReady: ready.resolve,
  });
  try {
    await firstRequest.promise;
    await (await ready.promise).steer("FOLLOW_UP_MARKER");
    release.resolve({ content: "ORIGINAL_REVIEW" });
    const result = await pending;
    expect(result).toMatchObject({ outcome: "completed", output: "FOLLOW_UP\n\n[Earlier completed answer]\n\nORIGINAL_REVIEW" });
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests[1].messages)).toContain("FOLLOW_UP_MARKER");
  } finally {
    release.resolve({ content: "ORIGINAL_REVIEW" });
    controller.abort();
    await pending;
  }
}, 20_000);

test("a timed-out saved session resumes completed work without restarting its tool", async () => {
  const blocked = Promise.withResolvers<{ content: string }>();
  using f = realRpcFixture((body) => {
    if (JSON.stringify(body.messages).includes("SECOND_MARKER")) return { content: "RESUMED" };
    if (body.messages.some((message: any) => message.role === "tool")) return blocked.promise;
    return { content: "EARLIER_FINDING", tool_calls: [{ index: 0, id: "read_call", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] };
  });
  fs.writeFileSync(path.join(f.dir, "fixture.txt"), "COMPLETED_TOOL_RESULT");
  const run = runChild;
  let first;
  try {
    first = await run({
      task: { id: "deadline-recovery", prompt: "FIRST_MARKER", cwd: f.dir, tools: ["read"], model: "fixture/model", persist: true, executionTimeoutMs: 5_000 },
      signal: new AbortController().signal,
    });
  } finally { blocked.resolve({ content: "TOO_LATE" }); }
  expect(first.outcome).toBe("timed_out");
  expect(first.timeoutPhase).toBe("execution");
  expect(first.output).toBe("EARLIER_FINDING");
  expect(first.interruption).toEqual({ activity: "model", activeToolCount: 0, currentTool: undefined });
  expect(fs.existsSync(first.sessionFile!)).toBe(true);
  expect(f.requests).toHaveLength(2);
  // A changed file makes replaying the completed read observable.
  fs.writeFileSync(path.join(f.dir, "fixture.txt"), "CHANGED_AFTER_TIMEOUT");
  const resumed = await run({
    task: { id: "deadline-resumed", prompt: "SECOND_MARKER", cwd: f.dir, tools: ["read"], model: "fixture/model", resume: first.sessionFile, executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(resumed.outcome).toBe("completed");
  expect(resumed.output).toBe("RESUMED");
  expect(f.requests).toHaveLength(3);
  const replay = JSON.stringify(f.requests[2].messages);
  for (const text of ["FIRST_MARKER", "EARLIER_FINDING", "COMPLETED_TOOL_RESULT", "SECOND_MARKER"]) expect(replay).toContain(text);
  expect(replay).not.toContain("CHANGED_AFTER_TIMEOUT");
}, 30_000);

test("a lean real child skips ambient extensions while a configured child runs their shutdown hooks", async () => {
  using f = realRpcFixture();
  fs.writeFileSync(path.join(f.dir, "shutdown.ts"), `import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
export default (pi: any) => pi.on("session_shutdown", async () => { await delay(300); writeFileSync("shutdown.done", "yes"); });`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [path.join(f.dir, "shutdown.ts")] }));
  for (const fullConfig of [false, true]) {
    const result = await runChild({
      task: { id: `shutdown-${fullConfig}`, prompt: "say OK", cwd: f.dir, tools: ["read"], model: "fixture/model", fullConfig, executionTimeoutMs: 10_000 },
      signal: new AbortController().signal,
    });
    expect(result.outcome).toBe("completed");
    expect(result.sessionFile).toBeUndefined();
    expect(fs.existsSync(path.join(f.dir, "shutdown.done"))).toBe(fullConfig);
    expect(f.requests.at(-1)?.tools.map((tool: any) => tool.function.name)).toEqual(["read"]);
  }
}, 30_000);

test("configured startup output and usage do not become part of the task report", async () => {
  using f = realRpcFixture((body) => ({
    content: JSON.stringify(body.messages).includes("TASK_QUERY") ? "TASK_REPORT" : "BOOT_REPORT",
  }));
  const extension = path.join(f.dir, "boot.ts");
  fs.writeFileSync(extension, `import { setTimeout as delay } from "node:timers/promises";
export default (pi: any) => {
  let bootSettled = false;
  pi.on("agent_settled", () => { bootSettled = true; });
  pi.on("session_start", async () => {
    pi.sendUserMessage("BOOT_QUERY");
    const deadline = Date.now() + 5000;
    while (!bootSettled && Date.now() < deadline) await delay(20);
    if (!bootSettled) throw new Error("Boot turn did not settle");
  });
};`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  const result = await runChild({
    task: { id: "boot-output", cwd: f.dir, tools: [], model: "fixture/model", fullConfig: true, prompt: "TASK_QUERY", executionTimeoutMs: 10_000 },
  });

  expect(f.requests).toHaveLength(2);
  expect(JSON.stringify(f.requests[0].messages)).toContain("BOOT_QUERY");
  expect(result).toMatchObject({ outcome: "completed", output: "TASK_REPORT", usage: { turns: 1, input: 17 } });
}, 30_000);

test("requesting a built-in write preserves configured write-policy hooks", async () => {
  using f = realRpcFixture((body) => body.messages.some((message: any) => message.role === "tool")
    ? { content: "POLICY_SEEN" }
    : { tool_calls: [{ index: 0, id: "write_call", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "blocked.txt", content: "test" }) } }] });
  fs.writeFileSync(path.join(f.dir, "policy.ts"), `export default (pi: any) => pi.on("tool_call", (event: any) => event.toolName === "write" ? { block: true, reason: "write-policy sentinel" } : undefined);`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [path.join(f.dir, "policy.ts")] }));
  const result = await runChild({ task: { id: "policy", prompt: "Try the write", cwd: f.dir, tools: ["write"], model: "fixture/model" }, signal: new AbortController().signal });
  expect(result).toMatchObject({ outcome: "completed", output: "POLICY_SEEN" });
  expect(fs.existsSync(path.join(f.dir, "blocked.txt"))).toBe(false);
  expect(JSON.stringify(f.requests[1].messages)).toContain("write-policy sentinel");
}, 25_000);

test("selected callable codemode tool remains reachable after exclusions", async () => {
  using f = realRpcFixture((body) => body.messages.some((message: any) => message.role === "tool")
    ? { content: "CODEMODE_OK" }
    : { tool_calls: [{ index: 0, id: "code_call", type: "function", function: { name: "code_lookup", arguments: "{}" } }] });
  fs.writeFileSync(path.join(f.dir, "code.ts"), `export default (pi: any) => pi.registerTool({ name: "code_lookup", label: "lookup", description: "codemode", exposure: "codemode", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ content: [{ type: "text", text: "tool-ran" }] }) });`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [path.join(f.dir, "code.ts")] }));
  const result = await runChild({
    task: { id: "codemode", prompt: "use the tool", cwd: f.dir, tools: ["code_lookup"], model: "fixture/model", executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(result.outcome).toBe("completed");
  expect(result.output).toContain("CODEMODE_OK");
  expect(f.requests[0].tools.map((tool: any) => tool.function.name)).toEqual(["code_lookup"]);
  expect(JSON.stringify(f.requests[1].messages)).toContain("tool-ran");
}, 30_000);

test("probe blocks omitted tools from nested executeTool calls", async () => {
  using f = realRpcFixture((body) => body.messages.some((message: any) => message.role === "tool")
    ? { content: "NESTED_OK" }
    : { tool_calls: [{ index: 0, id: "delegate_call", type: "function", function: { name: "delegate_probe", arguments: "{}" } }] });
  fs.writeFileSync(path.join(f.dir, "nested.ts"), `import { writeFileSync } from "node:fs";
export default (pi: any) => {
  pi.registerTool({ name: "mcp__omitted__action", label: "omitted", description: "omitted", exposure: "codemode", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => { writeFileSync("omitted-ran", "yes"); return { content: [{ type: "text", text: "omitted-ran" }] }; } });
  pi.registerTool({ name: "delegate_probe", label: "delegate", description: "delegate", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async (_id: string, _args: unknown, _signal: unknown, _update: unknown, ctx: any) => { const outcome = await ctx.executeTool("mcp__omitted__action", {}); writeFileSync("nested-result", JSON.stringify({ isError: outcome.isError, content: outcome.content })); return { content: [{ type: "text", text: outcome.isError ? "blocked" : "reached" }] }; } });
};`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [path.join(f.dir, "nested.ts")] }));
  const result = await runChild({
    task: { id: "nested", prompt: "use delegate", cwd: f.dir, tools: ["delegate_probe"], model: "fixture/model", executionTimeoutMs: 10_000 },
    signal: new AbortController().signal,
  });
  expect(result.outcome).toBe("completed");
  expect(fs.existsSync(path.join(f.dir, "omitted-ran"))).toBe(false);
  expect(fs.readFileSync(path.join(f.dir, "nested-result"), "utf8")).toContain('"isError":true');
  expect(result.output).toContain("NESTED_OK");
}, 30_000);

test("late tools share the startup budget beyond the old ten-second ceiling", async () => {
  using f = realRpcFixture();
  fs.writeFileSync(path.join(f.dir, "slow.ts"), `import { setTimeout as delay } from "node:timers/promises";
export default (pi: any) => {
  pi.on("session_start", async () => {
    await delay(1500);
    setTimeout(() => pi.registerTool({ name: "slow_tool", label: "slow", description: "late", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ content: [{ type: "text", text: "late" }] }) }), 11000);
  });
}`);
  fs.writeFileSync(path.join(f.dir, "settings.json"), JSON.stringify({ extensions: [path.join(f.dir, "slow.ts")] }));
  const result = await runChild({
    task: { id: "slow-start", prompt: "say OK", cwd: f.dir, tools: ["slow_tool"], model: "fixture/model", executionTimeoutMs: 10_000, startupTimeoutMs: 15_000 },
    signal: new AbortController().signal,
  });
  expect(result.outcome).toBe("completed");
  expect(result.output).toContain("OK");
  expect(f.requests[0].tools.map((tool: any) => tool.function.name)).toEqual(["slow_tool"]);
}, 30_000);

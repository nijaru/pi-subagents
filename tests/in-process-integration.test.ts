import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { SubagentManager } from "../extensions/pi-subagents/manager.ts";
import { resolveLaunch, type SubagentParams } from "../extensions/pi-subagents/params.ts";
import { SubagentRuntime } from "../extensions/pi-subagents/runtime.ts";
import { assistant, parentContext } from "./fixtures/session.ts";

interface RequestBody {
  messages: { role: string; content: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
}

function fixture(mode: "hold" | "reply" | "length" | "invalid" | "bash" | "compact" | "text" = "text") {
  const requests: RequestBody[] = [];
  const received = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
      requests.push(await request.json() as RequestBody);
      received.resolve();
      if (mode === "hold") {
        request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
        await disconnected.promise;
      }
      const input = mode === "compact" && requests.length === 2 ? 125000 : 17;
      const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({
        id: "completion", object: "chat.completion.chunk", created: 0, model: "model",
        choices: [{ index: 0, delta, finish_reason }],
        usage: finish_reason ? { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4 } : undefined,
      })}\n\n`;
      const structured = mode === "reply" || mode === "length" || mode === "invalid";
      const call = (structured || mode === "bash") && requests.length === 1;
      const delta = call ? { tool_calls: [{ index: 0, id: "call_reply", type: "function",
        function: mode === "bash" ? { name: "bash", arguments: JSON.stringify({ command: "printf shell-sentinel" }) }
          : { name: "reply", arguments: mode === "invalid" ? "{}" : '{"ok":true}' } }] }
        : { content: structured && requests.length === 2 ? "" : `Reply ${requests.length}` };
      const finish = call ? "tool_calls" : mode === "length" ? "length" : "stop";
      return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, finish) + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "pi-in-process-"));
  const env = { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "test-only",
    models: [{ id: "model", contextWindow: 128000, maxTokens: 1024 },
      { id: "reasoner", reasoning: true, contextWindow: 128000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ transport: "sse", cacheWarming: "off", retry: { enabled: false } }));
  Object.assign(process.env, env);
  const ctx = parentContext(dir);
  const runtime = new SubagentRuntime();
  const manager = new SubagentManager({ createSession: (task, history) => runtime.createSession(task, history) });
  const start = (params: SubagentParams, signal?: AbortSignal) => manager.start(
    resolveLaunch(params, ["subagent", "read", "subagent_control"], ctx), signal,
  );
  return {
    dir, ctx, start, manager, requests, runtime, received: received.promise, disconnected: disconnected.promise,
    async [Symbol.asyncDispose]() {
      try {
        await manager.close();
        await runtime.dispose();
      } finally {
        disconnected.resolve();
        await server.stop(true);
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

test("fresh SDK session completes with read defaults and no parent history", async () => {
  await using h = fixture();
  (h.ctx.sessionManager as SessionManager).appendMessage({ role: "user", content: "private parent", timestamp: 1 });
  const result = await h.start({ prompt: "fresh task" }).done;
  expect(result).toMatchObject({ status: "completed", output: "Reply 1", usage: { totalTokens: 21 } });
  expect(h.requests).toHaveLength(1);
  expect(JSON.stringify(h.requests[0]!.messages)).not.toMatch(/private parent|PARENT_SYSTEM_SENTINEL/);
  expect(h.requests[0]!.tools?.map(t => t.function.name).sort()).toEqual(["find", "grep", "ls", "read"]);
});

test("real shell output reaches the inspector but not serialized progress or reports", async () => {
  await using h = fixture("bash");
  const updates: unknown[] = [];
  const run = h.manager.start(resolveLaunch({ prompt: "run", tools: ["bash"] }, [], h.ctx),
    undefined, progress => updates.push(progress));
  const result = await run.done;
  expect(result.status).toBe("completed");
  expect(updates).toContainEqual(expect.objectContaining({ currentTool: "bash", activityStartedAt: expect.any(Number) }));
  expect(h.manager.steps(run.handle)).toMatchObject([{ name: "bash", tail: "shell-sentinel", failed: false }]);
  expect(JSON.stringify([updates, result, h.manager.inspect(run.handle)])).not.toContain("shell-sentinel");
  h.manager.pruneFinished();
  expect(h.manager.steps(run.handle)).toEqual([]);
});

const structuredTask = { prompt: "check", tools: [], schema: {
  type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"],
} };

test("reply alone completes a structured run with empty final text and is not inherited", async () => {
  await using h = fixture("reply");
  const result = await h.start(structuredTask).done;
  expect(h.requests[0]!.tools?.map(t => t.function.name)).toEqual(["reply"]);
  expect(result).toMatchObject({ status: "completed", output: '{\n  "ok": true\n}' });
  expect(result.error).toBeUndefined();
  expect(await h.start({ resume: result.id, prompt: "continue" }).done).toMatchObject({ status: "completed", output: "Reply 3" });
  expect(h.requests[2]!.tools ?? []).toEqual([]);
});

test.each(["text", "invalid"] as const)("schema fails without a validated reply (%s)", async mode => {
  await using h = fixture(mode);
  const result = await h.start(structuredTask).done;
  expect(result).toMatchObject({ status: "failed", error: "Child finished without calling the required reply tool." });
  if (mode === "text") expect(result.output).toBe("Reply 1");
});

test("a recorded reply does not mask an output limit", async () => {
  await using h = fixture("length");
  expect((await h.start(structuredTask).done).status).toBe("incomplete");
});

test("fork sends parent prompt, branch and a paired result for the outstanding delegation", async () => {
  await using h = fixture();
  const parent = h.ctx.sessionManager as SessionManager;
  parent.appendMessage({ role: "user", content: "parent question", timestamp: 1 });
  parent.appendMessage({ ...assistant(""), stopReason: "toolUse", content: [
    { type: "toolCall", id: "call_pending", name: "subagent", arguments: { prompt: "child task" } },
  ] });
  expect(await h.start({ prompt: "child task", fork: true }).done).toMatchObject({ status: "completed", forked: true });
  const { messages, tools } = h.requests[0]!;
  expect(messages[0]!.content).toBe("PARENT_SYSTEM_SENTINEL");
  expect(JSON.stringify(messages.at(-4))).toContain("parent question");
  expect(messages.at(-3)).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_pending" }] });
  expect(messages.at(-2)).toMatchObject({ role: "tool", tool_call_id: "call_pending" });
  expect(JSON.stringify(messages.at(-2))).toContain("[delegated to subagent]");
  expect(JSON.stringify(messages.at(-1))).toContain("child task");
  expect(tools?.map(t => t.function.name)).toEqual(["read"]);
  expect(parent.getBranch()).toHaveLength(2);
});

test("resume sends the previous exchange with the follow-up and honors a tool override", async () => {
  await using h = fixture();
  const first = await h.start({ prompt: "remember this" }).done;
  const next = await h.start({ prompt: "follow up", resume: first.id, tools: [] }).done;
  expect(next).toMatchObject({ status: "completed", resumedFrom: first.id, output: "Reply 2" });
  const { messages, tools } = h.requests[1]!;
  expect(messages.slice(-3).map(m => m.role)).toEqual(["user", "assistant", "user"]);
  expect(JSON.stringify(messages)).toMatch(/remember this.*Reply 1.*follow up/);
  expect(tools ?? []).toEqual([]);
});

test("a final answer returns before automatic compaction; resume compacts before continuing", async () => {
  await using h = fixture("compact");
  const first = await h.start({ prompt: "earlier context" }).done;
  // Keep the final turn larger than Pi's recent-history budget so the first can be summarized.
  const second = await h.start({ resume: first.id, prompt: "x".repeat(90_000) }).done;
  expect(second).toMatchObject({ status: "completed", output: "Reply 2" });
  expect(h.requests).toHaveLength(2);
  const next = await h.start({ resume: second.id, prompt: "continue" }).done;
  expect(next).toMatchObject({ status: "completed", output: "Reply 4" });
  expect(JSON.stringify(h.requests[3]!.messages)).toMatch(/Reply 3.*continue/);
});

test("aborting a blocking child interrupts the actual HTTP request", async () => {
  await using h = fixture("hold");
  const controller = new AbortController();
  const run = h.start({ prompt: "wait" }, controller.signal);
  await Promise.race([h.received, run.done.then(result => { throw new Error(result.error ?? result.status); })]);
  controller.abort();
  expect((await run.done).status).toBe("cancelled");
  await h.disconnected;
  expect(h.requests).toHaveLength(1);
});

test("configured SDK child loads a custom tool but excludes delegation extensions", async () => {
  await using h = fixture();
  const extensions = ["custom", "subagent", "subagent_control"].map(name => {
    const file = join(h.dir, `${name}.js`);
    writeFileSync(file, `export default pi => pi.registerTool({ name: '${name}', label: '${name}', description: 'fixture',
      parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) });`);
    return file;
  });
  writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ extensions }));
  const { session, shutdown } = await h.runtime.createSession({
    cwd: h.dir, model: "fixture/model", prompt: "test", tools: ["custom"],
  }, SessionManager.inMemory(h.dir));
  try {
    expect(session.getActiveToolNames()).toContain("custom");
    const names = [...session.getAllTools().map(t => t.name), ...session.getCallableToolNames()];
    expect(names).not.toContain("subagent");
    expect(names).not.toContain("subagent_control");
  } finally { await shutdown?.(); await session.dispose(); }
});

test("model-changing forks use the new model default without breaking branch links", async () => {
  await using h = fixture();
  writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ modelThinkingLevels: { "fixture/reasoner": "low" } }));
  const parent = h.ctx.sessionManager as SessionManager;
  parent.appendMessage({ role: "user", content: "before", timestamp: 1 });
  parent.appendThinkingLevelChange("high");
  parent.appendMessage(assistant("after"));
  const result = await h.start({ fork: true, model: "fixture/reasoner", prompt: "continue" }).done;
  expect(result).toMatchObject({ status: "completed", thinking: "low" });
  expect(JSON.stringify(h.requests[0]!.messages)).toMatch(/before.*after.*continue/);
  expect(parent.buildSessionContext().thinkingLevel).toBe("high");
});

test("model-changing resumes use the new model default instead of stale branch thinking", async () => {
  await using h = fixture();
  const first = await h.start({ model: "fixture/reasoner", thinking: "high", prompt: "first" }).done;
  expect(first).toMatchObject({ status: "completed", model: "fixture/reasoner", thinking: "high" });
  const second = await h.start({ resume: first.id, model: "fixture/model", prompt: "switch" }).done;
  expect(second).toMatchObject({ status: "completed", model: "fixture/model", thinking: "off" });
  expect(JSON.stringify(h.requests[1]!.messages)).toMatch(/first.*Reply 1.*switch/);
});

test("session_start registers tools headlessly; shutdown runs on success and missing tools", async () => {
  await using h = fixture();
  const extension = join(h.dir, "dynamic.js");
  const log = join(h.dir, "lifecycle");
  writeFileSync(extension, `import { appendFileSync } from 'node:fs';
    export default pi => {
      pi.on('session_start', async (_, ctx) => {
        const {ui} = ctx;
        ui.notify('ignored'); ui.setStatus('test', 'ignored');
        if (ctx.hasUI || ctx.mode !== 'print' || await ui.confirm('a','b') || await ui.select('a',['b']) ||
            await ui.editor('a') || await ui.input('a')) return;
        pi.registerTool({name:'dynamic', label:'dynamic', description:'fixture', parameters:{type:'object',properties:{}},
          execute: async () => ({content:[]})});
      });
      pi.on('session_shutdown', (event, ctx) => appendFileSync(${JSON.stringify(log)}, ctx.mode + ':' + event.reason + ';'));
    }`);
  writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  const run = (tool: string) => h.manager.start({ cwd: h.dir, model: "fixture/model", prompt: "test", tools: [tool], background: false }).done;
  expect(await run("dynamic")).toMatchObject({ status: "completed" });
  expect(h.requests[0]!.tools?.map(t => t.function.name)).toEqual(["dynamic"]);
  expect(await run("absent")).toMatchObject({ status: "failed", error: expect.stringContaining("absent") });
  expect(await run("powershell")).toMatchObject({ status: "completed" });
  expect(h.requests).toHaveLength(2);
  expect(readFileSync(log, "utf8")).toBe("print:quit;print:quit;");
});

test.each(["direct", "codemode"])("builtin MCP waits for %s tool discovery", async exposure => {
  await using h = fixture();
  const server = join(h.dir, "server.cjs");
  writeFileSync(server, `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const {method, id, params} = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize' ? {protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'demo',version:'1'}} :
      {tools:[{name:'echo',description:'echo',inputSchema:{type:'object', properties:{}}}]};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  });`);
  writeFileSync(join(h.dir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [server], exposure } } }));
  const result = await h.manager.start({ cwd: h.dir, model: "fixture/model", prompt: "test", tools: ["mcp__demo__echo"], background: false }).done;
  expect(result.error).toBeUndefined();
  expect(result.status).toBe("completed");
  expect(h.requests[0]!.tools?.map(t => t.function.name)).toEqual(["mcp__demo__echo"]);
});

test("provider sync replaces stale config and removes only mirrored providers", async () => {
  await using _fixture = fixture();
  const parent = await ModelRuntime.create();
  const child = await ModelRuntime.create();
  const runtime = new SubagentRuntime(child);
  try {
    const registry = new ModelRegistry(parent);
    child.registerProvider("local", { apiKey: "local-only" });
    parent.registerProvider("mirror", { apiKey: "first", headers: { old: "obsolete" } });
    await runtime.syncProviders(registry);
    expect(child.getRegisteredProviderConfig("mirror")?.apiKey).toBe("first");
    parent.unregisterProvider("mirror");
    parent.registerProvider("mirror", { apiKey: "second" });
    await runtime.syncProviders(registry);
    expect(child.getRegisteredProviderConfig("mirror")).toEqual({ apiKey: "second" });
    parent.unregisterProvider("mirror");
    await runtime.syncProviders(registry);
    expect(child.getRegisteredProviderIds()).toEqual(["local"]);
  } finally { await runtime.dispose(); await parent.dispose(); await child.dispose(); }
});

test("workspace LRU refreshes hot entries and evicts cold discovery", async () => {
  await using h = fixture();
  const open = async (i: number) => {
    const cwd = join(h.dir, String(i));
    mkdirSync(cwd, { recursive: true });
    const { session } = await h.runtime.createSession({ cwd, model: "fixture/model", prompt: "test", tools: [] }, SessionManager.inMemory(cwd));
    try { return session.systemPrompt; } finally { await session.dispose(); }
  };
  for (let i = 0; i < 16; i++) await open(i);
  for (const i of [0, 1]) writeFileSync(join(h.dir, String(i), "AGENTS.md"), "NEW_CONTEXT");
  await open(0);
  await open(16);
  expect(await open(0)).not.toContain("NEW_CONTEXT");
  expect(await open(1)).toContain("NEW_CONTEXT");
});

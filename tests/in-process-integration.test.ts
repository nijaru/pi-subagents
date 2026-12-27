import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SubagentManager } from "../extensions/pi-subagents/manager.ts";
import { resolveLaunch, type SubagentParams } from "../extensions/pi-subagents/params.ts";
import { SubagentRuntime } from "../extensions/pi-subagents/runtime.ts";
import { assistant, parentContext } from "./fixtures/session.ts";

interface RequestBody {
  messages: { role: string; content: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
}

function fixture(hold = false) {
  const requests: RequestBody[] = [];
  const received = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
      requests.push(await request.json() as RequestBody);
      received.resolve();
      if (hold) {
        request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
        await disconnected.promise;
      }
      const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({
        id: "completion", object: "chat.completion.chunk", created: 0, model: "model",
        choices: [{ index: 0, delta, finish_reason }],
        usage: finish_reason ? { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 } : undefined,
      })}\n\n`;
      return new Response(chunk({ role: "assistant", content: `Reply ${requests.length}` }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "pi-in-process-"));
  const env = { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "test-only",
    models: [{ id: "model", contextWindow: 128000, maxTokens: 1024 }],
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
    dir, ctx, start, requests, runtime, received: received.promise, disconnected: disconnected.promise,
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

test("fork sends parent prompt, branch and a paired result for the outstanding delegation", async () => {
  await using h = fixture();
  const parent = h.ctx.sessionManager as SessionManager;
  parent.appendMessage({ role: "user", content: "parent question", timestamp: 1 });
  parent.appendMessage({ ...assistant(""), stopReason: "toolUse", content: [
    { type: "toolCall", id: "call_pending", name: "subagent", arguments: { prompt: "child task" } },
  ] });
  expect(await h.start({ prompt: "child task", fork: true }).done).toMatchObject({ status: "completed", forked: true });
  const { messages, tools } = h.requests[0]!;
  expect(JSON.stringify(messages[0])).toContain("PARENT_SYSTEM_SENTINEL");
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

test("aborting a blocking child interrupts the actual HTTP request", async () => {
  await using h = fixture(true);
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
  const { session } = await h.runtime.createSession({
    id: "leaf", cwd: h.dir, model: "fixture/model", prompt: "test", tools: ["custom"],
  }, SessionManager.inMemory(h.dir));
  try {
    expect(session.getActiveToolNames()).toContain("custom");
    const names = [...session.getAllTools().map(t => t.name), ...session.getCallableToolNames()];
    expect(names).not.toContain("subagent");
    expect(names).not.toContain("subagent_control");
  } finally { await session.dispose(); }
});

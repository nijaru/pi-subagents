import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SubagentManager } from "../extensions/pi-subagents/manager.ts";
import { realRpcFixture } from "./fixtures/real-rpc.ts";

test("configured real Pi child loads extensions and allows requested custom tools", async () => {
  using fixture = realRpcFixture((body) => {
    const messages = body.messages as any[];
    const toolResults = messages.filter((message) => message.role === "tool");
    if (toolResults.length === 0) {
      return { tool_calls: [{ index: 0, id: "probe_call", type: "function", function: { name: "probe_tool", arguments: "{}" } }] };
    }
    if (toolResults.length === 1) {
      return { tool_calls: [{ index: 0, id: "read_call", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] };
    }
    return { content: "CONFIGURED_OK" };
  });
  fs.writeFileSync(path.join(fixture.dir, "fixture.txt"), "FILE_SENTINEL");
  fs.writeFileSync(path.join(fixture.dir, "probe.ts"), `export default (pi: any) => pi.registerTool({
  name: "probe_tool", label: "probe", description: "Returns a sentinel", parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => ({ content: [{ type: "text", text: "CUSTOM_RESULT" }], details: {} }),
});`);
  fs.writeFileSync(path.join(fixture.dir, "settings.json"), JSON.stringify({ extensions: [path.join(fixture.dir, "probe.ts")] }));
  const manager = new SubagentManager();
  try {
    const started = manager.start({
      prompt: "Call probe_tool, then read fixture.txt.",
      background: false,
      cwd: fixture.dir,
      tools: ["read", "probe_tool"],
      model: "fixture/model",
    });
    const result = await started.done;
    expect(result.status).toBe("completed");
    expect(result.output).toBe("CONFIGURED_OK");
    expect(result.usage?.turns).toBeGreaterThanOrEqual(1);
    const toolText = JSON.stringify(fixture.requests.map((request: any) => request.messages));
    expect(toolText).toContain("CUSTOM_RESULT");
    expect(toolText).toContain("FILE_SENTINEL");
    const childTools = (fixture.requests[0]!.tools as any[]).map((tool) => (tool.function ?? tool).name);
    expect(childTools.sort()).toEqual(["probe_tool", "read"]);
  } finally {
    await manager.close();
  }
}, 30_000);

test("configured child fails before model work when a parent-only tool is missing", async () => {
  using fixture = realRpcFixture();
  const manager = new SubagentManager();
  try {
    const result = await manager.start({
      prompt: "inspect", background: false, cwd: fixture.dir, tools: ["read", "parent_only"], model: "fixture/model",
    }).done;
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Missing child tools: parent_only");
    expect(fixture.requests).toHaveLength(0);
  } finally {
    await manager.close();
  }
}, 30_000);

test("configured child fails before model work when an MCP tool is unavailable at the first prompt", async () => {
  using fixture = realRpcFixture();
  const manager = new SubagentManager();
  try {
    const result = await manager.start({
      prompt: "inspect", background: false, cwd: fixture.dir, tools: ["read", "mcp__missing__tool"], model: "fixture/model",
    }).done;
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Missing child tools: mcp__missing__tool");
    expect(fixture.requests).toHaveLength(0);
  } finally {
    await manager.close();
  }
}, 30_000);

test("parallel real children preserve both answers when one is steered", async () => {
  const bothStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using fixture = realRpcFixture(async (body) => {
    if (fixture.requests.length === 2) bothStarted.resolve();
    await release.promise;
    const messages = JSON.stringify(body.messages);
    if (messages.includes("OTHER_TASK")) return { content: "OTHER_ANSWER" };
    return { content: messages.includes("ALSO_CHECK") ? "SECOND_FINDINGS" : "FIRST_FINDINGS" };
  });
  const manager = new SubagentManager();
  try {
    const start = (prompt: string) => manager.start({
      prompt, background: false, cwd: fixture.dir, tools: [], model: "fixture/model",
    });
    const first = start("CHECK");
    const other = start("OTHER_TASK");
    await Promise.race([bothStarted.promise, first.done, other.done]);
    expect(fixture.requests).toHaveLength(2);
    expect((await manager.steer(first.handle, "ALSO_CHECK")).status).toBe("running");
    release.resolve();
    expect((await first.done).output).toBe("FIRST_FINDINGS\n\nSECOND_FINDINGS");
    expect((await other.done).output).toBe("OTHER_ANSWER");
  } finally {
    release.resolve();
    await manager.close();
  }
}, 30_000);

test("real child resumes with history in a new blocking run", async () => {
  using fixture = realRpcFixture((body) => {
    const text = JSON.stringify(body.messages);
    if (text.includes("SECOND_TURN")) return { content: "SECOND_ANSWER" };
    return { content: "FIRST_ANSWER" };
  });
  const manager = new SubagentManager();
  try {
    const started = manager.start({
      prompt: "FIRST_TURN", background: false, cwd: fixture.dir, tools: [], model: "fixture/model", persist: true,
    });
    const first = await started.done;
    expect(first.status).toBe("completed");
    expect(first.output).toBe("FIRST_ANSWER");
    expect(first.sessionFile).toBeDefined();
    expect(fs.existsSync(first.sessionFile!)).toBe(true);

    const options = { resume: started.handle, prompt: "SECOND_TURN", background: false };
    expect(() => manager.start(options, AbortSignal.abort())).toThrow("cancelled");
    expect(manager.inspect(started.handle).status).toBe("completed");
    expect(fixture.requests).toHaveLength(1);

    const resumed = manager.start(options);
    expect(resumed.handle).not.toBe(started.handle);
    const second = await resumed.done;
    expect(manager.inspect(started.handle).output).toBe("FIRST_ANSWER");
    expect(second.status).toBe("completed");
    expect(second.output).toBe("SECOND_ANSWER");
    expect(second.sessionFile).toBe(first.sessionFile);
    const secondRequest = fixture.requests.find((request: any) => JSON.stringify(request.messages).includes("SECOND_TURN"));
    expect(JSON.stringify(secondRequest?.messages)).toContain("FIRST_ANSWER");
  } finally {
    await manager.close();
  }
}, 30_000);

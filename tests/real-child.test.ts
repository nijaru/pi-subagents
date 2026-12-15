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

test("real persistent child resumes with session history on send", async () => {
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

    const resumed = await manager.send(started.handle, "SECOND_TURN");
    expect(resumed.mode).toBe("resumed");
    expect(resumed.result.status).toBe("running");
    const second = await manager.join(started.handle);
    expect(second.status).toBe("completed");
    expect(second.output).toBe("SECOND_ANSWER");
    expect(second.sessionFile).toBe(first.sessionFile);
    const secondRequest = fixture.requests.find((request: any) => JSON.stringify(request.messages).includes("SECOND_TURN"));
    expect(JSON.stringify(secondRequest?.messages)).toContain("FIRST_ANSWER");
  } finally {
    await manager.close();
  }
}, 30_000);

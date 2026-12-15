import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import register from "../extensions/pi-subagents/index.ts";

const fakeCli = path.resolve(import.meta.dir, "fixtures/fake-child.mjs");

function extensionHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-index-"));
  const saved = { ...process.env };
  process.env.PI_SUBAGENT_CLI = fakeCli;
  process.env.PI_SUBAGENT_SESSION_DIR = path.join(dir, "sessions");
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.FAKE_CHILD_STARTUP;
  const tools = new Map<string, any>();
  const handlers = new Map<string, (...args: any[]) => any>();
  const sent: { message: any; options: any }[] = [];
  const usages: any[] = [];
  const pi = {
    registerMessageRenderer() {},
    on(event: string, callback: (...args: any[]) => any) { handlers.set(event, callback); },
    registerTool(definition: any) { tools.set(definition.name, definition); },
    registerCommand() {},
    getActiveTools() { return ["read", "grep", "find", "ls"]; },
    appendUsage(record: any) { usages.push(record); },
    sendMessage(message: any, options: any) { sent.push({ message, options }); },
  };
  register(pi as any);
  const ctx = {
    cwd: dir,
    tools: [],
    model: { provider: "fixture", id: "model" },
    thinkingLevel: "medium",
    modelRegistry: { find() { return undefined; } },
  };
  const close = async () => {
    await handlers.get("session_shutdown")?.();
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, tools, handlers, sent, usages, ctx, close };
}

test("subagent rejects an already-aborted call before spawning", async () => {
  const h = extensionHarness();
  try {
    const signal = AbortSignal.abort();
    await expect(h.tools.get("subagent").execute("call-1", { prompt: "SCENARIO_OK" }, signal, undefined, h.ctx))
      .rejects.toThrow("Subagent cancelled.");
    const captures = fs.readdirSync(h.dir).filter((name) => name.startsWith(".fake-child-"));
    expect(captures).toEqual([]);
  } finally {
    await h.close();
  }
});

for (const [boundary, event] of [
  ["session_tree", {}], ["agent_settled", { aborted: true }],
  ["agent_before_settle", { outcome: "error" }], ["turn_end", { outcome: "aborted" }],
] as const) test(`${boundary} disarms pending background deliveries`, async () => {
  const h = extensionHarness();
  try {
    const started = await h.tools.get("subagent").execute("call-1", { prompt: "SCENARIO_SLOW", background: true }, undefined, undefined, h.ctx);
    const handle = started.details.results[0].id as string;
    h.handlers.get(boundary)?.(event, {});
    const deadline = Date.now() + 5_000;
    while (!h.usages.length && Date.now() < deadline) await Bun.sleep(20);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.sent).toEqual([]);
    const status = await h.tools.get("subagent_control").execute("call-2", { action: "status", id: handle }, undefined, undefined, h.ctx);
    expect(status.details.results[0].status).toBe("completed");
  } finally {
    await h.close();
  }
});

test("background completion is delivered as a follow-up message and recorded as usage", async () => {
  const h = extensionHarness();
  try {
    const started = await h.tools.get("subagent").execute("call-1", { prompt: "SCENARIO_SLOW", background: true, label: "slow" }, undefined, undefined, h.ctx);
    expect(started.details.results[0]).toMatchObject({ status: "running", label: "slow" });
    h.handlers.get("turn_end")?.({ outcome: "error" }, {}); // Pi may retry.
    const deadline = Date.now() + 5_000;
    while (!h.sent.length && Date.now() < deadline) await Bun.sleep(20);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(h.sent[0]!.message.customType).toBe("subagent-result");
    expect(h.sent[0]!.message.content).toContain("SLOW_DONE");
    expect(h.usages).toHaveLength(1);
    expect(h.usages[0]).toMatchObject({ kind: "subagent", provider: "fixture", model: "model", note: "slow" });
  } finally {
    await h.close();
  }
});

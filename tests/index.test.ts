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
  const commands = new Map<string, any>();
  const handlers = new Map<string, (...args: any[]) => any>();
  const sent: { message: any; options: any }[] = [];
  const usages: any[] = [];
  const pi = {
    registerMessageRenderer() {},
    on(event: string, callback: (...args: any[]) => any) { handlers.set(event, callback); },
    registerTool(definition: any) { tools.set(definition.name, definition); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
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
  return { dir, tools, commands, handlers, sent, usages, ctx, close };
}

test("blocking progress contains only running snapshots and cannot mutate the result", async () => {
  const h = extensionHarness();
  try {
    const updates: any[] = [];
    const result = await h.tools.get("subagent").execute("progress", { prompt: "SCENARIO_TOOLS" }, undefined, (update: any) => {
      updates.push(update);
      const child = update.details.results[0];
      if (child.usage) child.usage.input = -1;
      child.tools.length = 0;
    }, h.ctx);
    expect(updates.some((update) => update.content[0].text.includes("tool (read)"))).toBe(true);
    expect(updates.some((update) => update.content[0].text.includes(" tok"))).toBe(true);
    expect(updates.every((update) => update.details.results[0].status === "running")).toBe(true);
    expect(JSON.stringify(updates)).not.toMatch(/SCENARIO_TOOLS|TOOL_NARRATION|SECRET_RESULT|FINAL_ANSWER/);
    expect(result.details.results[0].usage.input).toBe(11);
    expect(result.details.results[0].tools).toContain("read");
    expect(result.details.results[0].output).toBe("FINAL_ANSWER");
  } finally {
    await h.close();
  }
});

test("cancelling from initial progress prevents spawn and releases admission", async () => {
  const h = extensionHarness();
  try {
    const controller = new AbortController();
    const result = await h.tools.get("subagent").execute("cancel", { prompt: "SCENARIO_STALL" }, controller.signal,
      () => controller.abort(), h.ctx);
    expect(result.details.results[0].status).toBe("cancelled");
    expect(fs.readdirSync(h.dir).filter((name) => name.startsWith(".fake-child-"))).toEqual([]);
  } finally {
    await h.close();
  }
});

test("/subagents <id> inspects a retained report without another turn", async () => {
  const h = extensionHarness();
  try {
    const result = await h.tools.get("subagent").execute("inspect", { prompt: "SCENARIO_OK \u001b[31mITEM\u001b[0m" }, undefined, undefined, h.ctx);
    const id = result.details.results[0].id;
    const messages: string[] = [];
    const ui = { notify: (message: string) => messages.push(message) };
    await h.commands.get("subagents").handler(id, { ui });
    expect(messages[0]).toContain("SCENARIO_OK ITEM");
    expect(messages[0]).not.toContain("\u001b");
    await h.commands.get("subagents").handler(`stop ${id}`, { ui });
    expect(messages[1]).toContain("SCENARIO_OK ITEM");
    expect(h.sent).toEqual([]);
    expect(h.usages).toHaveLength(1);
  } finally {
    await h.close();
  }
});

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
    h.handlers.get(boundary)?.({ type: boundary, ...event }, {});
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

test("busy reports join the next successful Pi turn exactly once", async () => {
  const h = extensionHarness();
  try {
    h.handlers.get("agent_start")!();
    const start = (prompt: string) => h.tools.get("subagent").execute(prompt, { prompt, background: true }, undefined, undefined, h.ctx);
    await Promise.all([start("one"), start("two")]);
    const deadline = Date.now() + 4000;
    while (h.usages.length < 2 && Date.now() < deadline) await Bun.sleep(10);
    const turn = h.handlers.get("turn_end")!;
    const existing = { type: "custom", customType: "other", data: {} };
    const event = { type: "turn_end", outcome: "completed", entries: [existing], context: { canContinue: false } };
    expect(turn({ ...event, outcome: "error" }, {})).toBeUndefined();
    const result = turn(event, {});
    expect(result.continue).toBe(true);
    expect(result.entries[0]).toBe(existing);
    expect(result.entries[1].details.results).toHaveLength(2);
    expect(turn(event, {})).toBeUndefined();
    h.handlers.get("agent_settled")!({ aborted: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.sent).toEqual([]);
  } finally {
    await h.close();
  }
});

test("one-shot hosts reject background launches before spawn", async () => {
  const h = extensionHarness();
  try {
    for (const mode of ["print", "json"]) {
      await expect(h.tools.get("subagent").execute("single", { prompt: "check", background: true }, undefined, undefined, { ...h.ctx, mode }))
        .rejects.toThrow("No child started");
    }
    expect(h.usages).toEqual([]);
  } finally {
    await h.close();
  }
});

test("subagent resume blocks by default, preserving previous history and launch settings", async () => {
  const h = extensionHarness();
  try {
    const tool = h.tools.get("subagent");
    const first = await tool.execute("a", { prompt: "FIRST", persist: true, tools: [] }, undefined, undefined, h.ctx);
    const resume = first.details.results[0].id;
    const next = await tool.execute("b", { prompt: "SECOND", resume }, undefined, undefined, { ...h.ctx, model: undefined });
    expect(next.details.results[0]).toMatchObject({ status: "completed", resumedFrom: resume, tools: [], model: "fixture/model" });
    expect(next.details.results[0].id).not.toBe(resume);
    expect(next.content[0].text).toContain("SECOND");
    expect(h.sent).toEqual([]);
  } finally {
    await h.close();
  }
});

test("shutdown records accumulated usage once without retaining or delivering background reports", async () => {
  const h = extensionHarness();
  try {
    const run = h.tools.get("subagent");
    for (const prompt of ["SCENARIO_STEER", "SCENARIO_ACCOUNT"]) {
      await run.execute(prompt, { prompt, background: true }, undefined, undefined, h.ctx);
    }
    const list = async () => (await h.tools.get("subagent_control").execute("list", { action: "status" })).details.results;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rows = await list();
      if (rows.some((r: any) => r.usage?.turns) && rows.some((r: any) => r.currentTool)) break;
      await Bun.sleep(10);
    }
    await h.handlers.get("session_shutdown")!();
    expect(h.usages.map(r => r.usage.input).sort()).toEqual([3, 4]);
    expect(await list()).toEqual([]);
    expect(h.sent).toEqual([]);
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

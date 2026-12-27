import { expect, spyOn, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../extensions/pi-subagents/index.ts";
import { SubagentRuntime } from "../extensions/pi-subagents/runtime.ts";
import type { ChildResult } from "../extensions/pi-subagents/types.ts";
import { FakeSession, parentContext } from "./fixtures/session.ts";

type Result = { content: { text: string }[]; details: { results: ChildResult[] }; isError: boolean };
function harness(hold = false) {
  const session = new FakeSession(hold);
  const create = spyOn(SubagentRuntime.prototype, "createSession").mockResolvedValue(
    { session, model: "fixture/model", thinking: "off" } as unknown as Awaited<ReturnType<SubagentRuntime["createSession"]>>,
  );
  const dispose = spyOn(SubagentRuntime.prototype, "dispose");
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, (...args: any[]) => Promise<Result>>();
  const commands = new Map<string, (...args: any[]) => Promise<void>>();
  const notices: string[] = [];
  const ledger: any[] = [];
  const recorded = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<unknown>();
  const pi: Partial<ExtensionAPI> = {
    registerMessageRenderer() {},
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    registerTool(tool) { tools.set(tool.name, tool.execute as (...args: any[]) => Promise<Result>); },
    registerCommand(name, command) { commands.set(name, command.handler); },
    getActiveTools: () => ["read", "subagent"],
    appendUsage(record) { ledger.push(record); recorded.resolve(); },
    sendMessage(message, options) { sent.resolve({ message, options }); },
  };
  register(pi as ExtensionAPI);
  const ctx = parentContext();
  const emit = (type: string, fields = {}) => handlers.get(type)!({ type, ...fields }, ctx);
  const launch = (params = {}, mode = "tui", update?: (result: Result) => void) =>
    tools.get("subagent")!("call", { prompt: "task", ...params }, undefined, update, { ...ctx, mode });
  const control = (action: string, id?: string, message?: string) =>
    tools.get("subagent_control")!("control", { action, id, message }, undefined, undefined, ctx);
  const command = (args: string) => commands.get("subagents")!(args, { ui: { notify: (s: string) => notices.push(s) } });
  return {
    launch, control, command, notices, emit, session, create, dispose, ledger, recorded: recorded.promise, sent: sent.promise,
    async [Symbol.asyncDispose]() {
      try { if (!dispose.mock.calls.length) await emit("session_shutdown"); }
      finally { create.mockRestore(); dispose.mockRestore(); }
    },
  };
}

test("blocking delegation reports content-free progress and appends usage once", async () => {
  await using h = harness();
  const updates: Result[] = [];
  const result = await h.launch({ label: "review" }, "print", update => updates.push(update));
  expect(result.details.results[0]).toMatchObject({ status: "completed", output: "Answer: task" });
  expect(updates.length).toBeGreaterThan(0);
  expect(updates.every(u => u.details.results[0]?.status === "running")).toBe(true);
  expect(JSON.stringify(updates)).not.toContain("Answer:");
  expect(h.ledger).toHaveLength(1);
  expect(h.ledger[0]).toMatchObject({ kind: "subagent", provider: "fixture", model: "model", note: "review", usage: { totalTokens: 5 } });
  expect(h.ledger[0].usage).not.toHaveProperty("turns");
  expect(result).not.toHaveProperty("usage");
});

test("print and json reject background before session creation", async () => {
  await using h = harness();
  for (const mode of ["print", "json"]) await expect(h.launch({ background: true }, mode)).rejects.toThrow("No child started");
  expect(h.create).not.toHaveBeenCalled();
});

test("idle background sends a follow-up; status lists summaries or one full report", async () => {
  await using h = harness();
  const { id, status } = (await h.launch({ background: true })).details.results[0]!;
  expect(status).toBe("running");
  expect(await h.sent).toMatchObject({ message: { customType: "subagent-result" }, options: { triggerTurn: true, deliverAs: "followUp" } });
  expect((await h.control("status")).details.results[0]?.output).toBeUndefined();
  expect((await h.control("status", id)).details.results[0]?.output).toBe("Answer: task");
});

test("local inspection shows bounded shell activity; cancellation freezes only timings in the report", async () => {
  await using h = harness(true);
  const updates: Result[] = [];
  const pending = h.launch({}, "tui", update => updates.push(update));
  await h.session.started.promise;
  const id = updates.at(-1)!.details.results[0]!.id;
  const call = { toolCallId: "shell", toolName: "bash", args: { command: "make private-target" } };
  h.session.emit({ ...call, type: "tool_execution_start" });
  for (let i = 0; i < 100; i++) {
    h.session.emit({ ...call, type: "tool_execution_update",
      partialResult: { content: [{ type: "text", text: `\x1b[31mprivate-line-${i}\x1b[0m` }] } });
  }
  expect(updates.filter(r => r.details.results[0]?.currentTool)).toHaveLength(2);
  await h.command(id);
  expect(h.notices.at(-1)).toContain("make private-target");
  expect(h.notices.at(-1)).toContain("private-line-99");
  expect(h.notices.at(-1)).not.toContain("\x1b");
  const status = await h.control("status", id);
  const stop = await h.control("stop", id);
  const result = await pending;
  expect(result.details.results[0]).toMatchObject({ status: "cancelled", currentTool: "bash",
    lastUpdateAt: expect.any(Number), interruptedAt: expect.any(Number) });
  expect(stop.content[0]!.text).toContain("before cancellation");
  expect(JSON.stringify([status, stop, result, updates])).not.toContain("private-");
});

test("models, steer and stop never launch a session", async () => {
  await using h = harness(true);
  expect((await h.control("models")).content[0]!.text).toContain("fixture/model (off)");
  const { id } = (await h.launch({ background: true })).details.results[0]!;
  expect((await h.control("steer", id, "correction")).content[0]!.text).toContain("queued");
  h.session.steer = async () => "handled";
  expect((await h.control("steer", id, "another")).content[0]!.text).toContain("handled");
  expect(h.session.corrections).toEqual(["correction"]);
  expect((await h.control("stop", id)).details.results[0]?.status).toBe("cancelled");
  expect(h.create).toHaveBeenCalledTimes(1);
});

test.each(["turn_end", "agent_before_settle"])("%s appends reports exactly once, preserving existing entries", async boundary => {
  await using h = harness();
  h.emit("agent_start");
  await h.launch({ background: true });
  await h.recorded;
  const prior = { type: "custom_message", customType: "other" };
  const event = { outcome: "completed", entries: [prior] };
  expect(h.emit("turn_end", { ...event, outcome: "error" })).toBeUndefined();
  const result = h.emit(boundary, event);
  expect(result.continue).toBe(true);
  expect(result.entries).toEqual([prior, expect.objectContaining({ customType: "subagent-result", content: expect.stringContaining("Answer: task") })]);
  expect(h.emit(boundary, event)).toBeUndefined();
});

test.each(["session_tree", "agent_settled", "turn_end", "agent_before_settle"])("%s interruption cancels background", async type => {
  await using h = harness(true);
  h.emit("agent_start");
  await h.launch({ background: true });
  await h.session.started.promise;
  h.emit(type, { aborted: true, outcome: type === "agent_before_settle" ? "error" : "aborted" });
  expect(h.session.aborted).toBe(true);
  await h.recorded;
  expect(h.emit("turn_end", { outcome: "completed", entries: [] })).toBeUndefined();
});

test("shutdown joins child disposal, closes admission and disposes the runtime", async () => {
  await using h = harness(true);
  await h.launch({ background: true });
  await h.session.started.promise;
  await h.emit("session_shutdown");
  expect(h.session.aborted && h.session.disposed).toBe(true);
  expect(h.dispose).toHaveBeenCalledTimes(1);
  expect(h.ledger).toHaveLength(1);
  await expect(h.launch()).rejects.toThrow("closing");
});

test("/subagents lists, stops, inspects and clears without another model call", async () => {
  await using h = harness(true);
  const { id } = (await h.launch({ background: true })).details.results[0]!;
  await h.command("");
  await h.command(`stop ${id}`);
  await h.command(id);
  await h.command("clear");
  await h.command("");
  expect(h.notices[0]).toContain("1 running");
  expect(h.notices[1]).toContain("[cancelled]");
  expect(h.notices[2]).toEqual(h.notices[1]);
  expect(h.notices[3]).toBe("Cleared 1 finished child.");
  await h.command("clear");
  expect(h.notices.at(-1)).toBe("Cleared 0 finished children.");
  expect(h.notices[4]).toBe("No retained children.");
});

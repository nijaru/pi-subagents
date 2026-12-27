import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { ChildEvents } from "../extensions/pi-subagents/events.ts";
import { parentContext } from "./fixtures/session.ts";
import { finalizeOutput, modelsText, reportText, summaryLine, truncateHeadTail, utf8Prefix, withCredentialHint } from "../extensions/pi-subagents/format.ts";
import { renderChildNotice, renderChildResult, stripTerminalControls } from "../extensions/pi-subagents/render.ts";
import { MAX_INLINE_OUTPUT_BYTES, MAX_STREAM_BYTES } from "../extensions/pi-subagents/limits.ts";
import { addUsage, emptyUsage, type ChildResult } from "../extensions/pi-subagents/types.ts";

const baseResult = (patch: Partial<ChildResult> = {}): ChildResult => ({
  id: "sa-1", status: "completed", output: "ANSWER", startedAt: 1000, finishedAt: 2000, ...patch,
});

test("models lists supported effort and prefers scoped models", () => {
  const ctx = parentContext();
  expect(modelsText(ctx)).toBe("Parent: fixture/model (off)\nAvailable models (thinking levels):\nfixture/model (off)");
  const model = { ...ctx.model!, id: "scoped" };
  expect(modelsText({ ...ctx, scopedModels: [{ model }] })).toEndWith("\nfixture/scoped (off)");
});

test("UTF-8 helpers never split code points", () => {
  expect(utf8Prefix("界🙂abc", 4)).toBe("界");
  expect(utf8Prefix("界🙂abc", 5)).toBe("界");
  expect(utf8Prefix("界🙂abc", 8)).toBe("界🙂a");
  const marker = "\n…[truncated]…\n";
  expect(truncateHeadTail("abcde" + "x".repeat(50) + "🙂ab", Buffer.byteLength(marker) + 10)).toBe(`abcde${marker}ab`);
  expect(truncateHeadTail("🙂abc", 3)).toBe("");
  const tail = truncateHeadTail("HEAD" + "x".repeat(200) + "TAIL", 40);
  expect(tail.startsWith("HEAD")).toBe(true);
  expect(tail.endsWith("TAIL")).toBe(true);
  expect(tail).toContain("[truncated]");
  expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(40);
});

test("large output spills to a readable file with a bounded inline preview", () => {
  const exact = "🙂".repeat(10 * 1024);
  expect(MAX_INLINE_OUTPUT_BYTES).toBe(40 * 1024);
  expect(finalizeOutput(exact, "sa-1")).toEqual({ output: exact });
  const big = "界🙂".repeat(30_000);
  const result = finalizeOutput(big, "sa-big");
  expect(result.outputFile).toBeDefined();
  expect(fs.readFileSync(result.outputFile!, "utf8")).toBe(big);
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_INLINE_OUTPUT_BYTES);
  expect(result.output).toContain("[Output truncated:");
  const marker = `Full output: ${result.outputFile}`;
  expect(result.output).toContain(marker);
  fs.rmSync(result.outputFile!, { force: true });
});

test("spill failure leaves a bounded diagnostic and no file claim", () => {
  const result = finalizeOutput("🙂".repeat(11000), "invalid\0name");
  expect(result.outputFile).toBeUndefined();
  expect(result.output).toContain("failed to write");
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40 * 1024);
});

test("report text renders completed, failed, running, and session states", () => {
  expect(summaryLine(baseResult())).toBe("sa-1 [completed] · 1s");
  expect(summaryLine(baseResult({ label: "review", model: "fixture/model", startedAt: 0, finishedAt: 250 }))).toBe('sa-1 "review" [completed] · 250ms · fixture/model');
  expect(summaryLine(baseResult({ status: "running", finishedAt: undefined, activity: "tool", currentTool: "read", startedAt: Date.now() }))).toContain("[running]");
  expect(summaryLine(baseResult({ status: "running", finishedAt: undefined, activity: "tool", currentTool: "read", startedAt: Date.now() }))).toContain("tool (read)");
  expect(reportText(baseResult({ label: "review" }))).toContain("ANSWER");
  expect(reportText(baseResult({ status: "failed", output: "PARTIAL", error: "provider died" }))).toContain("Error: provider died");
  expect(reportText(baseResult({ status: "failed", output: "PARTIAL", error: "provider died" }))).toContain("Partial output:\nPARTIAL");
  expect(summaryLine(baseResult({ model: "p/m", thinking: "low", forked: true }))).toEndWith("p/m (low) · forked");
  expect(reportText(baseResult({ resumedFrom: "sa-2", resumable: true }))).toContain("from sa-2");
  expect(reportText(baseResult({ resumedFrom: "sa-2", resumable: true }))).not.toContain("resumable");
  expect(withCredentialHint("No API key")).toContain("Hint:");
});

test("provider cost attribution starts false and requires every usage to report it", () => {
  const summary = emptyUsage();
  expect(summary.cost.totalFromProvider).toBe(false);
  const usage = (provider: boolean) => ({
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: provider ? 1 : 0, totalFromProvider: provider },
  });
  addUsage(summary, usage(true));
  expect(summary.cost.totalFromProvider).toBe(true);
  addUsage(summary, usage(false));
  expect(summary.cost.totalFromProvider).toBe(false);
});

test("stream reduces to final answer, excludes tool narration, and aggregates usage", () => {
  const events = new ChildEvents();
  const usage = { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 7, cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0, total: 0.35 } };
  events.accept({ type: "turn_start" } as any);
  events.accept({ type: "message_start", message: { role: "assistant", content: [] } } as any);
  events.accept({ type: "message_update", usage, assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as any);
  events.accept({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello " } } as any);
  events.accept({ type: "message_update", usage, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "hello world" } } as any);
  events.accept({ type: "message_end", message: { role: "assistant", content: "hello world", stopReason: "stop", usage } } as any);
  const outcome = events.finish({ kind: "settled" });
  expect(outcome.status).toBe("completed");
  expect(outcome.output).toBe("hello world");
  expect(outcome.usage?.input).toBe(4);
  expect(outcome.usage?.turns).toBe(1);
});

test("transitions are distinct from streaming activity and empty shell updates", () => {
  const events = new ChildEvents();
  const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } } as const;
  expect(events.accept(delta as any, 100)).toBe("transition");
  expect(events.accept(delta as any, 120)).toBe("update");
  expect(events.progress).toMatchObject({ activity: "text", activityStartedAt: 100, lastUpdateAt: 120 });
  const call = { toolCallId: "b", toolName: "bash", args: {} };
  expect(events.accept({ type: "tool_execution_start", ...call }, 200)).toBe("transition");
  const update = { type: "tool_execution_update", ...call } as const;
  expect(events.accept({ ...update, partialResult: { content: [] } }, 210)).toBe(false);
  expect(events.progress.lastUpdateAt).toBeUndefined();
  const output = { ...update, partialResult: { content: [{ type: "text", text: "ok" }] } };
  expect(events.accept(output, 300)).toBe("transition");
  expect(events.accept(output, 400)).toBe("update");
  expect(events.progress).toMatchObject({ activityStartedAt: 200, lastUpdateAt: 400 });
});

test("same-name concurrent calls keep their own clocks; quiet is not a timeout", () => {
  const events = new ChildEvents();
  const a = { toolCallId: "a", toolName: "bash", args: { command: "a" } };
  const b = { ...a, toolCallId: "b", args: { command: "b" } };
  events.accept({ ...a, type: "tool_execution_start" }, 1000);
  events.accept({ ...b, type: "tool_execution_start" }, 2000);
  events.accept({ ...a, type: "tool_execution_update", partialResult: { content: [{ type: "text", text: "a" }] } }, 3000);
  const row = () => baseResult({ status: "running", startedAt: 0, finishedAt: undefined, ...events.progress });
  expect(summaryLine(row(), 4000)).toContain("tool (bash +1) 2s · no output");
  events.accept({ ...b, type: "tool_execution_end", result: {}, isError: false }, 5000);
  expect(summaryLine(row(), 6000)).toContain("tool (bash) 5s · last output 3s ago");
  expect(summaryLine(row(), 123000)).toContain("[running] · tool (bash) 2m 2s · quiet for 2m 0s");
  const cancelled = { ...row(), status: "cancelled" as const, interruptedAt: 6000, finishedAt: 9000 };
  expect(summaryLine(cancelled, 999000)).toContain("last: tool (bash) 5s · last output 3s before cancellation");
});

test("recent tool previews are bounded and hide likely credentials", () => {
  const events = new ChildEvents();
  for (let i = 0; i < 10; i++) {
    const call = { toolCallId: String(i), toolName: "bash", args: { command: "API_KEY=hidden build" } };
    events.accept({ ...call, type: "tool_execution_start" }, i);
    events.accept({ ...call, type: "tool_execution_update",
      partialResult: { content: [{ type: "text", text: "Bearer hidden" }] } }, i);
    events.accept({ ...call, type: "tool_execution_end", result: {}, isError: false }, i);
  }
  expect(events.tools.steps).toHaveLength(6);
  expect(events.tools.steps[0]).toMatchObject({ startedAt: 4, preview: "[redacted]", tail: "[redacted]" });
});

test("streaming buffers stay bounded for noisy children and capture message model", () => {
  const events = new ChildEvents();
  events.accept({ type: "message_start", message: { role: "assistant", content: [] } } as any);
  for (let i = 0; i < 80; i++) {
    events.accept({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(100_000) } } as any);
  }
  const outcome = events.finish({ kind: "cancelled" });
  expect(Buffer.byteLength(outcome.output, "utf8")).toBeLessThanOrEqual(MAX_STREAM_BYTES + 64);
  expect(outcome.output).toContain("[stream truncated]");

  const modeled = new ChildEvents();
  modeled.accept({ type: "message_end", message: { role: "assistant", content: "ok", stopReason: "stop", provider: "fixture", model: "other" } } as any);
  expect(modeled.messageModel).toBe("fixture/other");
});

test("outcome preserves partial streaming text and truthful failure states", () => {
  const aborted = new ChildEvents();
  aborted.accept({ type: "message_start", message: { role: "assistant", content: [] } } as any);
  aborted.accept({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "PART" } } as any);
  const cancelled = aborted.finish({ kind: "cancelled" });
  expect(cancelled).toMatchObject({ status: "cancelled", output: "PART" });
  expect(cancelled.error).toContain("cancelled");

  const length = new ChildEvents();
  length.accept({ type: "message_end", message: { role: "assistant", content: "PARTIAL", stopReason: "length" } } as any);
  expect(length.finish({ kind: "settled" }).status).toBe("incomplete");

  const provider = new ChildEvents();
  provider.accept({ type: "message_end", message: { role: "assistant", content: "", stopReason: "error", errorMessage: "Invalid API key" } } as any);
  const failed = provider.finish({ kind: "settled" });
  expect(failed.status).toBe("failed");
  expect(failed.error).toContain("Hint:");

  const empty = new ChildEvents();
  empty.accept({ type: "message_end", message: { role: "assistant", content: "", stopReason: "stop" } } as any);
  expect(empty.finish({ kind: "settled" }).status).toBe("failed");
});

test("a failed follow-up keeps completed answers without claiming success", () => {
  const events = new ChildEvents();
  events.accept({ type: "message_end", message: { role: "assistant", content: "FIRST", stopReason: "stop" } } as any);
  events.accept({ type: "message_start", message: { role: "assistant", content: [] } } as any);
  events.accept({ type: "message_end", message: { role: "assistant", content: "PARTIAL", stopReason: "length" } } as any);
  expect(events.finish({ kind: "settled" })).toMatchObject({ status: "incomplete", output: "FIRST\n\nPARTIAL" });
});

test.each(["toolUse", "stop"])("completed answers exclude tool-use narration (%s)", (stopReason) => {
  const events = new ChildEvents();
  events.accept({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "NARRATION" }, { type: "toolCall", id: "c", name: "read", arguments: {} }], stopReason } } as any);
  events.accept({ type: "tool_execution_start", toolName: "read" } as any);
  expect(events.activity).toBe("tool");
  events.accept({ type: "tool_execution_end", toolName: "read" } as any);
  events.accept({ type: "message_end", message: { role: "assistant", content: "FINAL", stopReason: "stop" } } as any);
  const outcome = events.finish({ kind: "settled" });
  expect(outcome).toMatchObject({ status: "completed", output: "FINAL" });
});

test.each(["settled", "cancelled"] as const)("%s without a final answer omits tool narration", kind => {
  const events = new ChildEvents();
  events.accept({ type: "message_end", message: { role: "assistant", content: "NARRATION", stopReason: "toolUse" } } as any);
  expect(events.finish({ kind })).toMatchObject({ status: kind === "settled" ? "failed" : kind, output: "" });
});

test("render strips terminal controls and summarizes details", () => {
  expect(stripTerminalControls("\u001b[31mred\u001b[0m\u202E")).toBe("red");
  const result = baseResult({ label: "review" });
  const component = renderChildResult({ content: [{ type: "text", text: "ANSWER" }], details: { results: [result] }, isError: false } as any, { expanded: false });
  expect(component.render(120).join("\n")).toContain('sa-1 "review" [completed] · 1s');
  const notice = renderChildNotice({ content: "Subagent report:\nANSWER", details: { results: [result] } } as any, { expanded: false, outputPad: 0 } as any, {} as any);
  expect(notice?.render(120).join("\n")).toContain('sa-1 "review" [completed] · 1s');
});

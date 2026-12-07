import { expect, test } from "bun:test";
import { jsonBytes } from "../extensions/pi-subagents/bounds.ts";
import { childReports, childStatuses } from "../extensions/pi-subagents/reports.ts";
import { childResponse } from "../extensions/pi-subagents/response.ts";
import { emptyUsage, type ChildResult } from "../extensions/pi-subagents/types.ts";
import { Check } from "typebox/value";
import { SubagentDetailsSchema } from "../extensions/pi-subagents/result-schema.ts";

test("optional recovery paths cannot crowd primary causes out of a full failure batch", () => {
  const results = Array.from({ length: 32 }, (_, index): ChildResult => ({
    id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`, handle: `sa-${999999 + index}`,
    prompt: "inspect failure", cwd: "/workspace", tools: ["bash"],
    state: { status: "terminal", outcome: "failed", stopReason: "error", finishedAt: 1_700_000_003_100 },
    cleanupMs: 100, output: "partial report ".repeat(1000),
    startedAt: 1_700_000_000_000, taskFinishedAt: 1_700_000_003_000,
    lastActivityAt: 1_700_000_002_000,
    deadline: { phase: "execution", startedAt: 1_700_000_000_000, expiresAt: 1_700_000_003_000 },
    interruption: { activity: "tool", activeToolCount: 1, currentTool: "bash" },
    cleanup: { status: "confirmed" }, errorKind: "protocol",
    sessionFile: "/" + "s".repeat(763) + ".jsonl",
    errorMessage: `protocol failure ${index}: invalid response framing`, stderr: "", usage: emptyUsage(),
  }));
  const response = childResponse("wait", results, childReports);
  const text = response.content[0]!;
  if (text.type !== "text") throw new Error("Expected text report");
  for (const [index, result] of response.details!.results.entries()) {
    expect(result.errorMessage).toContain(`protocol failure ${index}`);
    expect(text.text).toContain(`protocol failure ${index}`);
  }
});

test("a full batch keeps answer text even when optional diagnostics would fill the budget", () => {
  const results = Array.from({ length: 32 }, (_, index): ChildResult => ({
    id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`, handle: `sa-${index + 1}`,
    label: `task ${index}`, prompt: "p".repeat(256), tools: ["read"], cwd: "/workspace",
    model: "fixture/model", thinking: "high", state: { status: "terminal", outcome: "completed", finishedAt: 3 },
    output: `answer ${index}: ` + "😀".repeat(1024), stderr: "d".repeat(1024),
    cleanup: { status: "confirmed" }, startedAt: 1, taskFinishedAt: 2, usage: emptyUsage(),
  }));
  const response = childResponse("wait", results, childReports);
  expect(jsonBytes(response.details)).toBeLessThanOrEqual(51200);
  for (const [index, result] of response.details.results.entries()) {
    expect(result.output).toStartWith(`answer ${index}: `);
    expect(response.content[0]!.text).toContain(result.output!);
  }
});

test("a full status list keeps every unread handle and a valid collection call", () => {
  const results = Array.from({ length: 32 }, (_, index): ChildResult => ({
    id: `child-${index}`, handle: `sa-${index + 1}`, unread: true,
    state: { status: "terminal", outcome: "completed", finishedAt: 2 },
    output: "large report ".repeat(3000), stderr: "", usage: emptyUsage(),
  }));
  const response = childResponse("status", results, childStatuses);
  expect(Check(SubagentDetailsSchema, response.structuredContent)).toBe(true);
  expect(response.details!.results.every((child) => child.unread)).toBe(true);
  const text = response.content[0]!;
  if (text.type !== "text") throw new Error("Expected text report");
  expect(text.text).toContain(JSON.stringify({ command: "wait", ids: results.map((child) => child.handle) }));
});

test.each(["run", "wait", "status", "stop"] as const)("a %s result preserves completed work while flagging unsafe cleanup", (command) => {
  const child: ChildResult = {
    id: "child", state: { status: "terminal", outcome: "completed", finishedAt: 2 },
    cleanup: { status: "unconfirmed", error: "descendant not confirmed stopped" },
    output: "usable answer", stderr: "", usage: emptyUsage(),
  };
  const response = childResponse(command, [child], childReports);
  expect(response.isError).toBe(true);
  expect(response.details!.results[0]).toMatchObject({ state: { outcome: "completed" }, output: "usable answer" });
  expect(response.structuredContent).toEqual(response.details);
  const text = response.content[0]!;
  if (text.type !== "text") throw new Error("Expected text report");
  expect(text.text).toContain("Do not rerun solely because of cleanup");
  expect(text.text).not.toContain("Partial report");
});

test.each(["run", "wait", "status", "stop"] as const)("a %s result distinguishes task failure from inspection and stopping", (command) => {
  const child: ChildResult = {
    id: "child", state: { status: "terminal", outcome: "cancelled", finishedAt: 2 },
    cleanup: { status: "confirmed" }, stderr: "", usage: emptyUsage(),
  };
  const response = childResponse(command, [child], childReports);
  expect(response.isError).toBe(command === "run" || command === "wait");
});

test.each(["completed", "failed"] as const)("one projected view supplies every %s report in text and structured results", (outcome) => {
  const original = Array.from({ length: 32 }, (_, index): ChildResult => ({
    id: `child-${index}`, handle: `sa-${index + 1}`, label: `task ${index}: ${"界".repeat(70)}`, prompt: "task ".repeat(200), cwd: "/workspace", tools: ["read"],
    state: { status: "terminal", outcome, finishedAt: 1_700_000_003_100 },
    startedAt: 1_700_000_000_000, taskFinishedAt: 1_700_000_003_000,
    deadline: { phase: "execution", startedAt: 1_700_000_000_000, expiresAt: 1_700_000_003_000 },
    lastActivityAt: 1_700_000_002_000, model: "m".repeat(200),
    interruption: outcome === "failed" ? { activity: "tool", activeToolCount: 3, currentTool: "a".repeat(256) } : undefined,
    cleanup: outcome === "failed" ? { status: "unconfirmed", error: "cleanup cause ".repeat(1000) } : { status: "confirmed" },
    errorMessage: outcome === "failed" ? `primary failure ${index}: ${"e".repeat(512)}` : undefined,
    output: `REPORT ${index}: ${"界😀x".repeat(4000)}`, stderr: "", usage: emptyUsage(),
  }));
  const before = JSON.stringify(original);
  const response = childResponse("wait", original, childReports);
  expect(response.details === response.structuredContent).toBe(true);
  expect(Check(SubagentDetailsSchema, response.details)).toBe(true);
  expect(jsonBytes(response.details)).toBeLessThanOrEqual(51200);
  const text = response.content[0]!;
  if (text.type !== "text") throw new Error("Expected text report");
  expect(Buffer.byteLength(text.text)).toBeLessThanOrEqual(51200);
  expect(text.text).toBe(childReports(response.details!.results));
  for (const [index, result] of response.details!.results.entries()) {
    expect(result.label).toBe(original[index]!.label);
    expect(text.text).toContain(`${result.handle} [${outcome}] · ${result.label}`);
    if (result.output) expect(text.text).toContain(result.output);
    expect(result.outputTruncation?.retainedBytes).toBe(Buffer.byteLength(result.output ?? ""));
    if (outcome === "failed") {
      expect(result.cleanup).toMatchObject({ status: "unconfirmed" });
      expect(text.text).toContain("Cleanup unconfirmed; admission and any session lease remain reserved");
    }
  }
  expect(JSON.stringify(original)).toBe(before);
});

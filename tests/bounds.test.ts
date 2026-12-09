import { describe, expect, test } from "bun:test";
import { boundChildResult, boundDetails, jsonBytes, minimalChildResult, truncateOutput } from "../extensions/pi-subagents/bounds.ts";
import { emptyUsage, type ChildResult } from "../extensions/pi-subagents/types.ts";
import { childReports as formatReports, childStatuses as formatStatuses } from "../extensions/pi-subagents/reports.ts";
import { childResponse } from "../extensions/pi-subagents/response.ts";

function modelText(format: typeof formatReports, results: ChildResult[]): string {
  const response = childResponse("wait", results, format);
  const text = response.content[0]!;
  if (text.type !== "text") throw new Error("Expected text response");
  return text.text;
}
test("long model ids are retained whole within budget", () => {
  const model = `provider/${"m".repeat(400)}`;
  const bounded = boundDetails({ command: "wait", results: [{ ...child(), model }] });
  expect(bounded.results[0]!.model).toBe(model);
});

const childReports = (results: ChildResult[]) => modelText(formatReports, results);
const childStatuses = (results: ChildResult[]) => modelText(formatStatuses, results);
import { Check } from "typebox/value";
import { SubagentDetailsSchema } from "../extensions/pi-subagents/result-schema.ts";

function child(id = "child-1"): ChildResult {
  return {
    id, prompt: "task", cwd: "/tmp", tools: ["read"], startedAt: 1,
    state: { status: "terminal", outcome: "failed", finishedAt: 2 },
    errorMessage: "\u0001".repeat(512), model: "\u0001".repeat(256),
    output: "😀\\\"\n".repeat(2000),
    outputTruncation: { truncated: false, originalBytes: 14000, retainedBytes: 14000 },
    stderr: "", usage: emptyUsage(),
  };
}

describe("serialized result bounds", () => {
  test("session and deadline metadata survive both result envelopes", () => {
    const metadata = { interruption: { activity: "tool" as const, activeToolCount: 3, currentTool: "bash" }, deadline: { phase: "execution" as const, startedAt: 1, expiresAt: 3 }, lastActivityAt: 2, sessionFile: "/tmp/session.jsonl", taskFinishedAt: 3, cleanupMs: 1, errorKind: "deadline" as const, timeoutPhase: "execution" as const };
    const result = { ...child(), ...metadata,
      state: { status: "terminal", outcome: "timed_out", finishedAt: 4 } as const };
    const minimal = minimalChildResult(result);
    const { sessionFile: _path, ...required } = metadata;
    expect(minimal).toMatchObject(required);
    expect(minimal.sessionFile).toBeUndefined();
    expect(minimal.omittedFields).toContain("sessionFile");
    const bounded = boundDetails({ command: "wait", results: [result] });
    expect(bounded.results[0]).toMatchObject(metadata);
    expect(Check(SubagentDetailsSchema, bounded)).toBe(true);
  });

  test("live activity pays for space in minimal and 32-child envelopes without stale truncation counts", () => {
    const metadata = { deadline: { phase: "execution" as const, startedAt: 1_700_000_000_000, expiresAt: 1_700_001_800_000 }, lastActivityAt: 1_700_000_000_000, activity: "tool" as const, currentTool: "a".repeat(256) };
    const results = Array.from({ length: 32 }, (_, index) => ({ ...child(`child-${index}`), ...metadata, state: { status: "running" } as const }));
    const minimal = minimalChildResult(results[0]!);
    expect(minimal).toMatchObject(metadata);
    expect(jsonBytes(boundChildResult(results[0]!, jsonBytes(minimal)))).toBeLessThanOrEqual(jsonBytes(minimal));
    const bounded = boundDetails({ command: "status", results });
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    expect(Check(SubagentDetailsSchema, bounded)).toBe(true);
    for (const result of bounded.results) {
      expect(result).toMatchObject(metadata);
      expect(result.outputTruncation?.retainedBytes).toBe(Buffer.byteLength(result.output ?? ""));
    }
    expect(Buffer.byteLength(childReports(results))).toBeLessThanOrEqual(51200);
  });

  test("32 interrupted children retain observations and recovery warnings within both budgets", () => {
    const interruption = { activity: "tool" as const, activeToolCount: 64, currentTool: "a".repeat(256) };
    const results = Array.from({ length: 32 }, (_, index) => ({ ...child(`child-${index}`), interruption }));
    const bounded = boundDetails({ command: "wait", results });
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    expect(Check(SubagentDetailsSchema, bounded)).toBe(true);
    for (const result of bounded.results) expect(result.interruption).toEqual(interruption);
    bounded.results[0]!.interruption!.activeToolCount = 0;
    expect(interruption.activeToolCount).toBe(64);
    const text = childReports(results);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(51200);
    expect(text.match(/reconcile workspace\/external state/g)).toHaveLength(32);
  });

  test("batch metadata cannot exceed either envelope or hide child identities", () => {
    const results = Array.from({ length: 32 }, (_, index): ChildResult => ({
      ...child(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`), handle: `sa-${1000 + index}`,
      prompt: "p".repeat(256), tools: ["a".repeat(256)],
      sessionFile: "/" + "segment/".repeat(86) + "session.jsonl", model: "provider/" + "m".repeat(200),
      startedAt: 1_700_000_000_000, taskFinishedAt: 1_700_000_003_000, cleanupMs: 100, lastActivityAt: 1_700_000_002_900,
      deadline: { phase: "execution", startedAt: 1_700_000_001_000, expiresAt: 1_700_000_003_000 },
      errorKind: "deadline", timeoutPhase: "execution", errorMessage: "Deadline expired",
      state: { status: "terminal", outcome: "timed_out", finishedAt: 1_700_000_003_100 },
      interruption: { activity: "tool", activeToolCount: 1, currentTool: "a".repeat(256) },
    }));
    const bounded = boundDetails({ command: "wait", results });
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    expect(Check(SubagentDetailsSchema, bounded)).toBe(true);
    for (const result of bounded.results) expect(result.interruption?.activeToolCount).toBe(1);
    for (const text of [childReports(results), childStatuses(results)]) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(51200);
      for (const result of results) expect(text).toContain(`${result.handle} [timed_out]`);
      expect(text.match(/reconcile workspace\/external state/g)).toHaveLength(32);
    }
    for (const [index, result] of bounded.results.entries()) {
      if (result.sessionFile) expect(result.sessionFile).toBe(results[index]!.sessionFile!);
      else expect(result.omittedFields).toContain("sessionFile");
    }
    expect(boundDetails({ command: "status", results: [results[0]!] }).results[0]!.sessionFile).toBe(results[0]!.sessionFile);
  });

  test("batch truncation adds metadata even when the original budget was not reached", () => {
    const result = { ...child(), output: "x".repeat(40_000), outputTruncation: undefined };
    const bounded = boundChildResult(result, 5_000);
    expect(bounded.output!.length).toBeLessThan(result.output.length);
    expect(bounded.outputTruncation).toMatchObject({
      truncated: true, originalBytes: 40_000, retainedBytes: Buffer.byteLength(bounded.output!),
    });
  });

  test("32 escaped diagnostics retain every identity within the default budget", () => {
    const results = Array.from({ length: 32 }, (_, i) => child(`child-${i}`));
    const original = JSON.stringify(results);
    const bounded = boundDetails({ command: "wait", results });
    expect(JSON.stringify(results)).toBe(original);
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    expect(Check(SubagentDetailsSchema, bounded)).toBe(true);
    expect(bounded.results.map(result => result.id)).toEqual(results.map(result => result.id));
    for (const [i, result] of bounded.results.entries()) {
      expect(result.state).toEqual(results[i]!.state);
      expect(result.errorMessage).toBeTruthy();
      expect(result.outputTruncation).toEqual({
        truncated: true, originalBytes: 14000,
        retainedBytes: Buffer.byteLength(result.output ?? ""),
      });
    }
  });

  test("exact minimal budgets fit; impossible budgets explicitly fail", () => {
    const result = child();
    const minimal = minimalChildResult(result);
    const bytes = jsonBytes(minimal);
    // Restoring short context can cost less than describing its omission.
    const bounded = boundChildResult(result, bytes);
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(bytes);
    expect(bounded.id).toBe(result.id);
    expect(bounded.state).toEqual(result.state);
    expect(() => boundChildResult(result, bytes - 1)).toThrow(RangeError);
    const details = { command: "wait" as const, results: [result, child("child-2")] };
    const minimalDetails = { ...details, results: details.results.map(minimalChildResult) };
    const budget = jsonBytes(minimalDetails);
    expect(boundDetails(details, budget)).toEqual(minimalDetails);
    expect(jsonBytes(boundDetails(details, budget + 1))).toBeLessThanOrEqual(budget + 1);
    expect(() => boundDetails(details, budget - 1)).toThrow(RangeError);
    expect(() => boundDetails({ command: "status", results: [] }, 0)).toThrow(RangeError);
    expect(() => boundDetails(details, NaN)).toThrow(RangeError);
  });

  test.each([1, 32])("small failures keep their full context and causes (%s children)", (count) => {
    const results = Array.from({ length: count }, (_, index) => ({
      ...child(`child-${index}`), prompt: "x", cwd: "/tmp", tools: [], model: undefined,
      output: undefined, outputTruncation: undefined, errorMessage: "bad",
    }));
    const bounded = boundDetails({ command: "wait", results });
    expect(bounded.results).toEqual(results);
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
  });

  test("large reports cannot starve task identity and diagnostic tails", () => {
    const result = { ...child(), prompt: "Investigate the failure", errorMessage: undefined, model: undefined,
      output: "x".repeat(51200), stderr: "early\n" + "s".repeat(10000) + "\nFINAL_STACK_TRACE",
      outputTruncation: { truncated: false, originalBytes: 51200, retainedBytes: 51200 } };
    const bounded = boundDetails({ command: "wait", results: [result] });
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    expect(bounded.results[0]!.prompt).toBe(result.prompt);
    expect(bounded.results[0]!.stderr).toContain("FINAL_STACK_TRACE");
    expect(bounded.results[0]!.output!.length).toBeGreaterThan(40000);
  });

  test("omitted context is explicit rather than a false empty execution value", () => {
    const result = { ...child(), errorMessage: undefined, model: undefined,
      tools: Array.from({ length: 64 }, (_, index) => `${index}-${"t".repeat(200)}`), cwd: "/" + "d".repeat(2000) };
    const bounded = boundChildResult(result, 1100);
    expect(bounded.tools).toBeUndefined();
    expect(bounded.cwd).toBeUndefined();
    expect(bounded.omittedFields).toEqual(["cwd", "tools"]);
    expect(Check(SubagentDetailsSchema, { command: "wait", results: [bounded] })).toBe(true);
    const rebound = boundDetails({ command: "status", results: [bounded] }).results[0]!;
    expect(rebound.omittedFields).toEqual(["cwd", "tools"]);
  });

  test("truncation guidance avoids repeat waits for a single report and identifies batch recovery by handle", () => {
    const result = { ...child("child-uuid"), handle: "sa-42",
      state: { status: "terminal", outcome: "completed", stopReason: "stop", finishedAt: 2 } as const,
      errorMessage: undefined, model: undefined, output: "x".repeat(5_000),
      outputTruncation: { truncated: false, originalBytes: 5_000, retainedBytes: 5_000 } };
    const bounded = boundChildResult(result, 1000);
    const single = formatReports([bounded]);
    expect(single).toContain("Waiting again cannot restore text omitted");
    expect(single).not.toContain("alone with wait");
    const batch = formatReports([bounded, { ...child("other-child"), output: "ok", outputTruncation: undefined }]);
    expect(batch).toContain("Inspect sa-42 alone with wait");
    expect(batch).not.toContain(`Inspect ${result.id} alone`);
  });

  test("small batch reports return unused space to the large report in both envelopes", () => {
    const results = Array.from({ length: 32 }, (_, index) => {
      const output = index === 0 ? "x".repeat(50000) : "ok";
      return { ...child(`child-${index}`), errorMessage: undefined, model: undefined, stderr: "", output,
        outputTruncation: { truncated: false, originalBytes: output.length, retainedBytes: output.length } };
    });
    const bounded = boundDetails({ command: "wait", results });
    expect(bounded.results.map((result) => result.id)).toEqual(results.map((result) => result.id));
    expect(bounded.results[0]!.output!.length).toBeGreaterThan(30000);
    expect(bounded.results.slice(1).every((result) => result.output === "ok")).toBe(true);
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(51200);
    const text = childReports(results);
    expect(text).toContain("x".repeat(30000));
    for (const result of results) expect(text).toContain(result.id);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(51200);
  });

  test("escaping is budgeted and existing truncation remains truthful", () => {
    const result = child();
    result.outputTruncation!.truncated = true;
    result.outputTruncation!.originalBytes = 20000;
    for (const budget of [600, 1000, 1800, 5000, 51200]) {
      const bounded = boundChildResult(result, budget);
      expect(jsonBytes(bounded)).toBeLessThanOrEqual(budget);
      expect(bounded.outputTruncation).toEqual({
        truncated: true, originalBytes: 20000,
        retainedBytes: Buffer.byteLength(bounded.output ?? ""),
      });
    }
  });
});

describe("output truncation", () => {
  test("ASCII and UTF-8 prefixes are bounded and truthful across digit boundaries", () => {
    for (const value of ["x".repeat(1200), "😀é中".repeat(200), "x".repeat(52)]) {
      const total = Buffer.byteLength(value);
      const budgets = new Set([0, 1, total - 1, total, total + 1, "[Output truncated]".length - 1, "[Output truncated]".length]);
      // Exercise either side of marker/prefix digit changes, rather than every
      // byte budget repeating the same assertions. UTF-8 also crosses code points.
      for (const kept of [0, 9, 10, 99, 100, 999, 1000]) {
        if (kept >= total) continue;
        const fit = kept + Buffer.byteLength(`\n\n[Output truncated: kept ${kept} of ${total} bytes.]`);
        for (const delta of [-1, 0, 1]) budgets.add(fit + delta);
      }
      for (const budget of budgets) {
        const output = truncateOutput(value, budget);
        expect(Buffer.byteLength(output)).toBeLessThanOrEqual(budget);
        expect(output).not.toContain("\ufffd");
        if (budget >= total) {
          expect(output).toBe(value);
          continue;
        }
        const match = output.match(/\n\n\[Output truncated: kept (\d+) of (\d+) bytes\.\]$/);
        if (!match) continue;
        const prefix = output.slice(0, match.index);
        expect(value.startsWith(prefix)).toBe(true);
        expect(Number(match[1])).toBe(Buffer.byteLength(prefix));
        expect(Number(match[2])).toBe(total);
        // The next whole code point must not fit with its truthful marker.
        const next = prefix + Array.from(value.slice(prefix.length))[0];
        const nextOutput = next + `\n\n[Output truncated: kept ${Buffer.byteLength(next)} of ${total} bytes.]`;
        expect(Buffer.byteLength(nextOutput)).toBeGreaterThan(budget);
      }
    }
  });
});

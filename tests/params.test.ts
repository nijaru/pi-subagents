import { expect, test } from "bun:test";
import { Check } from "typebox/value";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildForkEntries, ControlParamsSchema, resolveCwd, resolveLaunch, selectTools, SubagentParamsSchema,
  validateControl, validateSubagent,
} from "../extensions/pi-subagents/params.ts";
import { assistant, parentContext } from "./fixtures/session.ts";

const prompt = "review";
const resume = "sa-1";

test("fresh and fork accept bounded tasks, not obsolete options", () => {
  validateSubagent({ prompt });
  validateSubagent({ prompt, fork: true, cwd: "." });
  expect(Check(SubagentParamsSchema, { prompt, fork: true })).toBe(true);
  expect(Check(SubagentParamsSchema, { prompt, persist: true })).toBe(false);
  expect(Check(SubagentParamsSchema, { prompt, thinking: "invalid" })).toBe(false);
  expect(() => validateSubagent({ prompt: " " })).toThrow("blank");
  expect(() => validateSubagent({ prompt: "🙂".repeat(25601) })).toThrow("102400 bytes");
  expect(() => validateSubagent({ prompt, label: "a\nb" })).toThrow("one line");
  expect(() => validateSubagent({ prompt, model: "bad" })).toThrow("provider/model-id");
  expect(() => validateSubagent({ prompt, tools: ["read", "read"] })).toThrow("unique");
  expect(() => validateSubagent({ prompt, tools: ["bad tool"] })).toThrow("Invalid tool");
  expect(() => validateSubagent({ prompt, tools: Array(65).fill("read") })).toThrow("64");
  expect(resolveCwd(process.cwd(), "tests")).toBe(import.meta.dir);
  expect(() => resolveCwd(process.cwd(), import.meta.path)).toThrow("not a directory");
});

test("schema is a bounded object schema and supplies reply on any launch", () => {
  const schema = { type: "object", properties: { ok: { type: "boolean" } } };
  for (const extra of [{}, { fork: true }, { resume }]) {
    const params = { prompt, schema, tools: [], ...extra };
    expect(Check(SubagentParamsSchema, params)).toBe(true);
    expect(resolveLaunch(params, [], parentContext())).toMatchObject({ schema, tools: [] });
  }
  for (const invalid of [{}, { type: "array" }, Object.create(schema)]) {
    expect(() => validateSubagent({ prompt, schema: invalid })).toThrow("object");
  }
  expect(() => validateSubagent({ prompt, schema: { ...schema, bad: 1n } })).toThrow("JSON-serializable");
  expect(() => validateSubagent({ prompt, schema: { ...schema, title: "🙂".repeat(4096) } })).toThrow("16384 bytes");
  expect(() => validateSubagent({ prompt, schema, tools: ["reply"] })).toThrow("reply");
});

test("resume accepts overrides but neither fork nor cwd", () => {
  const params = { prompt, resume, label: "next", model: "p/m", thinking: "low" as const, tools: [] };
  validateSubagent(params);
  expect(resolveLaunch(params, [], parentContext())).toEqual({ ...params, background: false });
  const inherited = resolveLaunch({ prompt, resume }, [], parentContext());
  expect([inherited.model, inherited.thinking, inherited.tools]).toEqual([undefined, undefined, undefined]);
  expect(() => validateSubagent({ prompt, resume: "file.jsonl" })).toThrow("handle");
  for (const extra of [{ fork: true }, { fork: false }, { cwd: "." }]) {
    expect(() => validateSubagent({ prompt, resume, ...extra })).toThrow("fork or cwd");
  }
});

test("control fields depend on the action", () => {
  const id = resume;
  validateControl({ action: "status" });
  validateControl({ action: "status", id });
  validateControl({ action: "models" });
  validateControl({ action: "steer", id, message: "next" });
  validateControl({ action: "stop", id });
  expect(Check(ControlParamsSchema, { action: "send" })).toBe(false);
  expect(() => validateControl({ action: "models", id })).toThrow("does not accept id");
  expect(() => validateControl({ action: "status", message: "x" })).toThrow("only accepted");
  expect(() => validateControl({ action: "steer", id, message: " " })).toThrow("non-blank");
  expect(() => validateControl({ action: "steer", message: "x" })).toThrow("requires id");
  expect(() => validateControl({ action: "stop" })).toThrow("requires id");
  expect(() => validateControl({ action: "stop", id, message: "x" })).toThrow("only accepted");
});

test("fresh defaults are independent of active tools; forks inherit only non-delegation tools", () => {
  const active = ["subagent", "bash", "custom", "subagent_control"];
  expect(selectTools(undefined, active, [])).toEqual(["read", "grep", "find", "ls"]);
  expect(selectTools(undefined, active, [], true)).toEqual(["bash", "custom"]);
  expect(selectTools(undefined, ["subagent"], [], true)).toEqual([]);
  expect(selectTools(["read", "other"], active, ["other"], true)).toEqual(["read", "other"]);
  expect(selectTools([], active, [])).toEqual([]);
  expect(selectTools(["powershell"], [], [])).toEqual(["powershell"]);
  for (const name of ["subagent", "subagent_control"]) {
    expect(() => selectTools([name], active, [])).toThrow("leaves");
  }
  expect(() => selectTools(["missing"], active, [])).toThrow("missing");
});

test("effort is inherited only for a known matching parent model", () => {
  const ctx = parentContext();
  expect(resolveLaunch({ prompt }, [], ctx).thinking).toBe("off");
  expect(resolveLaunch({ prompt, model: "other/id" }, [], ctx).thinking).toBeUndefined();
  expect(resolveLaunch({ prompt }, [], { ...ctx, model: undefined }).thinking).toBeUndefined();
  expect(() => resolveLaunch({ prompt, thinking: "high" }, [], ctx)).toThrow("does not support");
});

test("fork closes only dangling calls in a linked copy of the current branch", () => {
  const ctx = parentContext();
  const parent = ctx.sessionManager as SessionManager;
  parent.appendMessage({ ...assistant(""), stopReason: "toolUse", content: ["a", "b", "c"].map(id => ({
    type: "toolCall", id, name: "read", arguments: {},
  })) });
  const leaf = parent.appendMessage({ role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false, timestamp: 1 });
  const entries = buildForkEntries(ctx);
  expect(entries).toHaveLength(5);
  const child = SessionManager.inMemory(ctx.cwd, undefined, entries);
  expect(child.getHeader()?.parentSession).toBe(parent.getSessionId());
  expect(child.getSessionId()).not.toBe(parent.getSessionId());
  expect(buildForkEntries(ctx)[0]!.id).not.toBe(child.getSessionId());
  expect(entries[3]).toMatchObject({ parentId: leaf, message: { role: "toolResult", toolCallId: "a" } });
  expect(entries[4]).toMatchObject({ parentId: entries[3]!.id, message: { role: "toolResult", toolCallId: "c" } });
  expect(parent.getBranch()).toHaveLength(2);
});

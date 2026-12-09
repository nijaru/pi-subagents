import { expect, test } from "bun:test";
import { ToolExecutionComponent, initTheme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import extension from "../extensions/pi-subagents/index.ts";
import { childListText, renderChildResult, stripTerminalControls } from "../extensions/pi-subagents/render.ts";
import { childReports, childStatus, childStatuses } from "../extensions/pi-subagents/reports.ts";
import { childResponse } from "../extensions/pi-subagents/response.ts";
import { emptyUsage, type ChildResult, type SubagentDetails } from "../extensions/pi-subagents/types.ts";

const child: ChildResult = {
  id: "900c096e-a585-4c0f-9089-25ada5a73466", handle: "sa-4821", label: "parser review", output: "retained answer",
  state: { status: "terminal", outcome: "completed", finishedAt: 8000 },
  cleanup: { status: "unconfirmed", error: "descendant still alive" }, stderr: "", usage: emptyUsage(),
};

test("Pi's tool row shows handle and outcome and expands the same bounded report", () => {
  initTheme("dark", false);
  let tool: ToolDefinition<any, any> | undefined;
  extension({ registerTool(value: ToolDefinition<any, any>) { tool = value; }, registerMessageRenderer() {}, registerCommand() {}, on() {} } as any);
  const row = new ToolExecutionComponent("subagent", "test-call", { command: "wait", ids: [child.handle] }, {}, tool, { requestRender() {} } as TUI, "/project");
  const report = childResponse("wait", [child], childReports);
  row.updateResult({ ...report, isError: report.isError ?? false });
  const compact = stripTerminalControls(row.render(80).join("\n"));
  expect(compact).toContain("sa-4821 [completed] · parser review · cleanup unconfirmed");
  expect(compact).not.toContain("retained answer");
  row.setExpanded(true);
  const full = stripTerminalControls(row.render(80).join("\n"));
  expect(full).toContain("descendant still alive");
  expect(full).toContain("retained answer");
  expect(full).toContain("Do not rerun solely because of cleanup");
});

test("compact status and the child list identify the unread handle", () => {
  const results: ChildResult[] = [
    { ...child, cleanup: { status: "confirmed" }, unread: true },
    { ...child, id: "child-2", handle: "sa-4822", cleanup: { status: "confirmed" } },
  ];
  const status = childResponse("status", results, childStatuses);
  const compact = renderChildResult(status, { expanded: false }).render(80).join("\n");
  for (const text of [compact, childListText(results)]) {
    expect(text).toContain("sa-4821 [completed] · unread");
    expect(text).toContain("sa-4822 [completed] · parser review");
    expect(text.match(/unread/g)).toHaveLength(1);
  }
});

test("legacy results fall back to safe, width-bounded text", () => {
  const text = "\u001b]52;c;private\u0007\u001b[31mold result\u001b[0m" + " 😀".repeat(200);
  const result = { content: [{ type: "text" as const, text }], details: undefined as unknown as SubagentDetails };
  const compact = renderChildResult(result, { expanded: false }).render(19);
  expect(compact).toHaveLength(1);
  expect(visibleWidth(compact[0]!)).toBeLessThanOrEqual(19);
  expect(compact[0]).toContain("old result");
  expect(compact[0]).not.toContain("private");
  expect(compact[0]).not.toContain("\u001b]");
  expect(compact[0]).not.toContain("\u001b[31m");
});

test("status keeps useful failure causes and partial output", () => {
  const text = childStatus({
    ...child, cleanup: { status: "confirmed" }, state: { status: "terminal", outcome: "failed", finishedAt: 8000 },
    errorMessage: "specific failure", output: "partial answer",
  });
  expect(text).toContain("cause: specific failure");
  expect(text).toContain("partial output: partial answer");
});

test("render tolerates missing or malformed content and legacy string content", () => {
  expect(renderChildResult({} as any, { expanded: false }).render(80)).toEqual(["(no output)"]);
  expect(renderChildResult({ content: [{ type: "text", text: 123 }] } as any, { expanded: false }).render(80)).toEqual(["(no output)"]);
  expect(renderChildResult({ content: "legacy text" } as any, { expanded: true }).render(80).join("").trim()).toBe("legacy text");
});

test("bidi controls are stripped from rendered rows", () => {
  expect(stripTerminalControls("sa-1\u202Eevil\u2066x")).toBe("sa-1evilx");
});

test("corrupt timestamps degrade instead of throwing", () => {
  const corrupt = {
    ...child, cleanup: { status: "confirmed" as const }, state: { status: "terminal" as const, outcome: "failed" as const, finishedAt: 8000 },
    deadline: { phase: "execution" as const, startedAt: 0, expiresAt: Number.NaN }, lastActivityAt: 9e15,
  };
  expect(() => childReports([corrupt])).not.toThrow();
  expect(() => childStatus(corrupt)).not.toThrow();
});

/** TUI rendering of subagent tool results and completion reports. */
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { utf8Prefix } from "./format.ts";
import { MAX_INLINE_OUTPUT_BYTES } from "./limits.ts";
import type { ChildResult, SubagentDetails } from "./types.ts";

export function stripTerminalControls(value: string): string {
  return stripVTControlCharacters(value).replace(/[^\P{Cc}\t\n]/gu, "").replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
}

function oneLine(value: string, limit = 320): string {
  return utf8Prefix(stripTerminalControls(value).replace(/\s+/g, " ").trim(), limit);
}

function summary(child: ChildResult): string {
  const name = oneLine(child.id);
  const state = child.status === "running" && child.activity ? `running · ${child.activity}` : child.status;
  const tool = child.status === "running" && child.currentTool ? ` (${oneLine(child.currentTool, 64)})` : "";
  return `${name} [${state}${tool}]${child.label ? ` · ${oneLine(child.label)}` : ""}`;
}

export function childListText(results: readonly ChildResult[]): string {
  return results.map(summary).join("\n");
}

function lines(rows: string[]): Component {
  return { render: (width) => rows.map((row) => truncateToWidth(row, width)), invalidate() {} };
}

function resultsFrom(details: unknown): ChildResult[] {
  const raw = (details as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is ChildResult =>
    item !== null && typeof item === "object" && typeof (item as ChildResult).id === "string" && typeof (item as ChildResult).status === "string");
}

export function renderChildCall(args: Record<string, unknown>, theme: Theme): Component {
  const name = typeof args.action === "string"
    ? `subagent_control ${oneLine(args.action, 32)}`
    : `subagent${args.background === true ? " · background" : ""}`;
  const label = typeof args.label === "string" ? ` · ${oneLine(args.label)}` : "";
  const id = typeof args.id === "string" ? ` · ${oneLine(args.id, 64)}` : "";
  return lines([theme.fg("toolTitle", `${name}${label}${id}`)]);
}

export function renderChildResult(result: AgentToolResult<SubagentDetails>, { expanded }: { expanded: boolean }): Component {
  const content: unknown = result.content;
  const entry = Array.isArray(content) ? content[0] : undefined;
  const rawText = entry?.type === "text" && typeof entry.text === "string" ? entry.text
    : typeof content === "string" ? content : "(no output)";
  const text = utf8Prefix(stripTerminalControls(rawText), MAX_INLINE_OUTPUT_BYTES);
  if (expanded) return new Text(text, 0, 0);
  const children = resultsFrom(result.details);
  return lines(children.length ? children.map(summary) : [oneLine(text)]);
}

export const renderChildNotice: MessageRenderer = (message, { expanded, outputPad }) => {
  const children = resultsFrom(message.details);
  if (!expanded && children.length) {
    return new Text(children.map(summary).join("\n"), outputPad, 0);
  }
  const text = typeof message.content === "string" ? message.content : "Subagent report ready.";
  return new Text(utf8Prefix(stripTerminalControls(text), MAX_INLINE_OUTPUT_BYTES), outputPad, 0);
};

import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import { truncateOutput } from "./bounds.ts";
import { MAX_OUTPUT_BYTES, MAX_RETAINED_RUNS } from "./limits.ts";
import { ChildResultSchema } from "./result-schema.ts";
import type { ChildResult, SubagentDetails } from "./types.ts";

export function stripTerminalControls(value: string): string {
  return stripVTControlCharacters(value).replace(/[^\P{Cc}\t\n]/gu, "");
}

function oneLine(value: string, limit = 320): string {
  return truncateOutput(stripTerminalControls(value).replace(/\s+/g, " ").trim(), limit);
}

function summary(child: ChildResult): string {
  const name = oneLine(child.handle ?? child.id.slice(0, 8));
  const state = child.state.status === "running" ? child.phase ?? "running" : child.state.outcome;
  const cleanup = child.cleanup?.status === "unconfirmed" ? " · cleanup unconfirmed" : "";
  return `${name} [${state}]${child.unread ? " · unread" : ""}${child.label ? ` · ${oneLine(child.label)}` : ""}${cleanup}`;
}

export function childListText(results: readonly ChildResult[]): string {
  return results.map(summary).join("\n");
}

function lines(rows: string[]): Component {
  return { render: (width) => rows.map((row) => truncateToWidth(row, width)), invalidate() {} };
}

export function renderChildCall(args: Record<string, unknown>, theme: Theme): Component {
  const command = typeof args.command === "string" ? ` ${oneLine(args.command, 32)}` : "";
  const label = typeof args.label === "string" ? ` · ${oneLine(args.label)}` : "";
  return lines([theme.fg("toolTitle", `subagent${command}${label}`)]);
}

export function renderChildResult(result: AgentToolResult<SubagentDetails>, { expanded }: { expanded: boolean }): Component {
  const entry = result.content[0];
  const text = truncateOutput(stripTerminalControls(entry?.type === "text" ? entry.text : "(no output)"), MAX_OUTPUT_BYTES);
  if (expanded) return new Text(text, 0, 0);
  // Older saved tool results can lack structured details.
  const children = Array.isArray(result.details?.results) ? result.details.results.slice(0, MAX_RETAINED_RUNS) : [];
  return lines(children.length && children.every((child) => Check(ChildResultSchema, child)) ? children.map(summary) : [oneLine(text)]);
}

export const renderChildNotice: MessageRenderer = (message, { outputPad }) =>
  new Text(typeof message.content === "string" ? oneLine(message.content, 4096) : "Child results ready; use subagent wait.", outputPad, 0);

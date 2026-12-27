/** TUI rendering of subagent tool results and completion reports. */
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { SubagentManager } from "./manager.ts";
import type { ToolStep } from "./tool-activity.ts";
import { activityText, formatElapsed, summaryLine, turnCount, utf8Prefix } from "./format.ts";
import type { ChildResult } from "./types.ts";

export function stripTerminalControls(value: string): string {
  return stripVTControlCharacters(value).replace(/[^\P{Cc}\t\n]/gu, "").replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
}

function oneLine(value: string, limit = 320): string {
  return utf8Prefix(stripTerminalControls(value).replace(/\s+/g, " ").trim(), limit);
}

function summary(child: ChildResult): string {
  const reason = child.error ? ` · ${oneLine(child.error, 160)}` : "";
  return oneLine(summaryLine(child) + reason, 640);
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
    : `subagent${args.fork === true ? " · fork" : ""}${args.background === true ? " · background" : ""}`;
  const label = typeof args.label === "string" ? ` · ${oneLine(args.label)}` : "";
  const run = args.id ?? args.resume;
  const id = typeof run === "string" ? ` · ${oneLine(run, 64)}` : "";
  return lines([theme.fg("toolTitle", `${name}${label}${id}`)]);
}

/** Local-only previews. Do not attach these to tool results or notifications. */
export function toolRows(steps: readonly ToolStep[], stoppedAt?: number): string[] {
  const now = stoppedAt ?? Date.now();
  return steps.flatMap(step => {
    const end = step.finishedAt;
    const mark = end === undefined ? (stoppedAt === undefined ? "…" : "–") : step.failed ? "×" : "✓";
    const time = formatElapsed(Math.max(0, (end ?? now) - step.startedAt));
    const row = `${mark} ${oneLine(step.name)} · ${time}${step.preview ? " · " + oneLine(step.preview) : ""}`;
    const tail = step.tail && oneLine(step.tail);
    return tail ? [row, `  ↳ ${tail}`] : [row];
  });
}

export function renderDelegation(manager: SubagentManager, result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial: boolean }, context: { state: { ticking?: boolean }; invalidate(): void }): Component {
  const child = resultsFrom(result.details)[0];
  const run = options.isPartial && child ? manager.live(child.id) : undefined;
  if (!run) return renderChildResult(result, options);

  // Redraw only this live row. Silence must not generate SDK events or refresh lastUpdateAt.
  if (!context.state.ticking) {
    context.state.ticking = true;
    const clock = setInterval(context.invalidate, 1000);
    clock.unref();
    void run.done.then(() => clearInterval(clock), () => clearInterval(clock));
  }
  const current = run.snapshot();
  const { usage } = current;
  const rows = [
    oneLine([current.id, activityText(current) || "starting"].join(" · ")),
    [
      `${formatElapsed(Math.max(0, Date.now() - current.startedAt))} elapsed`,
      usage?.turns && turnCount(usage.turns),
      usage?.totalTokens && `${usage.totalTokens.toLocaleString("en-US")} tok`,
      current.model && oneLine(current.model),
    ].filter(Boolean).join(" · "),
  ];
  if (options.expanded) rows.push(...toolRows(run.steps));
  return lines(rows);
}

export function renderChildResult(result: AgentToolResult<unknown>, { expanded }: { expanded: boolean }): Component {
  const content: unknown = result.content;
  const entry = Array.isArray(content) ? content[0] : undefined;
  const rawText = entry?.type === "text" && typeof entry.text === "string" ? entry.text
    : typeof content === "string" ? content : "(no output)";
  if (expanded) return new Text(stripTerminalControls(rawText), 0, 0);
  const children = resultsFrom(result.details);
  return lines(children.length ? children.map(summary) : [oneLine(rawText)]);
}

export const renderChildNotice: MessageRenderer = (message, { expanded, outputPad }) => {
  const children = resultsFrom(message.details);
  if (!expanded && children.length) {
    return new Text(children.map(summary).join("\n"), outputPad, 0);
  }
  const text = typeof message.content === "string" ? message.content : "Subagent report ready.";
  return new Text(stripTerminalControls(text), outputPad, 0);
};

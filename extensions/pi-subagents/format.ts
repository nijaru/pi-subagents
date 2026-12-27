/** Bounded text helpers and report formatting. One inline view; large output spills to a file. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isShell } from "./tool-activity.ts";
import { MAX_ERROR_BYTES, MAX_INLINE_OUTPUT_BYTES } from "./limits.ts";
import { failed, type ChildResult } from "./types.ts";

/** Return a UTF-8 prefix without splitting a code point. */
export function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) low = middle;
    else high = middle - 1;
  }
  if (low > 0 && low < value.length) {
    const last = value.charCodeAt(low - 1);
    if (last >= 0xd800 && last <= 0xdbff) low--;
  }
  return value.slice(0, low);
}

/** Return a UTF-8 suffix without splitting a code point. */
function utf8Suffix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Buffer.byteLength(value.slice(middle), "utf8") <= maxBytes) high = middle;
    else low = middle + 1;
  }
  if (low > 0 && low < value.length) {
    const first = value.charCodeAt(low);
    if (first >= 0xdc00 && first <= 0xdfff) low++;
  }
  return value.slice(low);
}

const HEAD_TAIL_MARKER = "\n…[truncated]…\n";

export function truncateHeadTail(value: string, maxBytes = MAX_ERROR_BYTES): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const markerBytes = Buffer.byteLength(HEAD_TAIL_MARKER, "utf8");
  if (maxBytes <= markerBytes) return utf8Prefix(value, maxBytes);
  const budget = maxBytes - markerBytes;
  const head = utf8Prefix(value, Math.ceil(budget / 2));
  const tail = utf8Suffix(value, budget - Buffer.byteLength(head, "utf8"));
  return head + HEAD_TAIL_MARKER + tail;
}

export function boundedError(value: string | undefined, maxBytes = MAX_ERROR_BYTES): string | undefined {
  return value === undefined ? undefined : truncateHeadTail(value, maxBytes);
}

/** Inline output capped at 40 KiB; anything larger spills to a readable file. */
export function finalizeOutput(text: string, id: string): { output: string; outputFile?: string } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= MAX_INLINE_OUTPUT_BYTES) return { output: text };
  const scope = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const dir = path.join(os.tmpdir(), `pi-subagents-${scope}`);
  const file = path.join(dir, `${id}-${Date.now()}-${randomUUID().slice(0, 8)}.md`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  } catch {
    const note = "\n\n[Output truncated: failed to write the full output to a spill file.]";
    return { output: truncateHeadTail(text, MAX_INLINE_OUTPUT_BYTES - Buffer.byteLength(note)) + note };
  }
  const markerFor = (keptBytes: number) => `\n\n[Output truncated: kept ${keptBytes} of ${totalBytes} bytes. Full output: ${file}]`;
  let prefix = utf8Prefix(text, Math.max(0, MAX_INLINE_OUTPUT_BYTES - Buffer.byteLength(markerFor(MAX_INLINE_OUTPUT_BYTES), "utf8")));
  let marker = markerFor(Buffer.byteLength(prefix, "utf8"));
  if (Buffer.byteLength(prefix + marker, "utf8") > MAX_INLINE_OUTPUT_BYTES) {
    prefix = utf8Prefix(prefix, Math.max(0, MAX_INLINE_OUTPUT_BYTES - Buffer.byteLength(marker, "utf8")));
    marker = markerFor(Buffer.byteLength(prefix, "utf8"));
  }
  const output = `${prefix}${marker}`;
  if (Buffer.byteLength(output, "utf8") <= MAX_INLINE_OUTPUT_BYTES) return { output, outputFile: file };
  return { output: prefix, outputFile: file };
}

export function withCredentialHint(message: string): string {
  return /No API key|Invalid API key|No models match pattern|API key.*not found/i.test(message)
    ? `${message}\n\nHint: Check the provider credentials and available models with subagent_control models.`
    : message;
}

export function formatElapsed(elapsedMs: number): string {
  if (elapsedMs < 1000) return `${Math.round(elapsedMs)}ms`;
  if (elapsedMs < 10_000) return `${(elapsedMs / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function age(start: number, end: number): string {
  return formatElapsed(Math.max(0, end - start));
}

export function activityText(result: ChildResult, now = Date.now()): string {
  if (!result.activity) return "";
  const end = result.interruptedAt ?? result.finishedAt ?? now;
  const { activity, currentTool, activeTools, activityStartedAt, lastUpdateAt } = result;
  const others = activeTools && activeTools > 1 ? ` +${activeTools - 1}` : "";
  const name = currentTool ? `tool (${currentTool}${others})` : activity;
  if (activityStartedAt === undefined) return name;
  const shell = isShell(currentTool);
  const silence = Math.max(0, end - (lastUpdateAt ?? activityStartedAt));
  let update: string;
  if (shell && silence >= 120_000) {
    update = `quiet for ${formatElapsed(silence)}`;
  } else if (lastUpdateAt !== undefined) {
    const when = result.interruptedAt !== undefined ? "before cancellation" : "ago";
    update = `last ${shell ? "output" : "update"} ${formatElapsed(silence)} ${when}`;
  } else {
    update = shell ? "no output" : "no updates";
  }
  return `${name} ${age(activityStartedAt, end)} · ${update}`;
}

export function turnCount(turns: number): string {
  return `${turns} turn${turns === 1 ? "" : "s"}`;
}

export function summaryLine(result: ChildResult, now = Date.now()): string {
  const label = result.label ? ` "${result.label}"` : "";
  const running = result.status === "running";
  const duration = Number.isFinite(result.startedAt) ? age(result.startedAt, result.finishedAt ?? now) : "";
  const activity = activityText(result, now);
  const tokens = result.usage?.totalTokens;
  const details = [
    activity && !running ? `last: ${activity}` : activity, running ? `${duration} elapsed` : duration,
    (running || activity) && result.usage?.turns ? turnCount(result.usage.turns) : "",
    tokens ? `${tokens.toLocaleString("en-US")} tok` : "",
    result.model && result.thinking ? `${result.model} (${result.thinking})` : result.model,
    result.forked && "forked",
    result.resumedFrom && `from ${result.resumedFrom}`,
    result.continuedBy && `continued as ${result.continuedBy}`,
  ].filter(Boolean).join(" · ");
  return `${result.id}${label} [${result.status}]${details ? ` · ${details}` : ""}`;
}

export function reportText(result: ChildResult): string {
  const lines = [summaryLine(result)];
  if (failed(result)) {
    if (result.error) lines.push(`Error: ${result.error}`);
    if (result.output) lines.push(`Partial output:\n${result.output}`);
  } else if (result.status === "running") {
    if (result.output) lines.push(result.output);
  } else {
    lines.push(result.output || "(no output)");
    if (result.error) lines.push(result.error.startsWith("Warning:") ? result.error : `Warning: ${result.error}`);
  }
  return lines.join("\n");
}

export function modelsText(ctx: ExtensionContext): string {
  const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
  const models = ctx.scopedModels.length ? ctx.scopedModels.map(entry => entry.model) : ctx.modelRegistry.getAvailable();
  return [
    `Parent: ${current}${ctx.thinkingLevel ? ` (${ctx.thinkingLevel})` : ""}`,
    models.length ? "Available models (thinking levels):" : "No available models.",
    ...models.map(model => `${model.provider}/${model.id} (${getSupportedThinkingLevels(model).join(", ")})`),
  ].join("\n");
}

export function statusText(results: readonly ChildResult[]): string {
  if (!results.length) return "No retained children.";
  return results.map(result => summaryLine(result)).join("\n");
}

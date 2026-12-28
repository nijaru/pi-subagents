/** Parent-facing result types, usage accumulation, and shared message helpers. */
import type { Message, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import type { FileEntry } from "@earendil-works/pi-coding-agent";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ModelThinkingLevel[];
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ChildStatus = "running" | "completed" | "failed" | "cancelled" | "incomplete";
export type ChildActivity = "model" | "thinking" | "text" | "tool" | "retry" | "compaction" | "settling" | "cleanup";

/** Waiting, thinking and streaming text share one model operation clock. */
export function operation(activity?: ChildActivity) {
  return activity === "thinking" || activity === "text" ? "model" : activity;
}

// Optional fields added after our minimum Pi version.
type ChildUsage = Usage & {
  imageOutput?: number;
  cost: Usage["cost"] & { totalFromProvider?: boolean };
};

export interface UsageSummary extends ChildUsage {
  turns: number;
}

/** Only these settings travel with a saved conversation. Never retain the task prompt. */
export interface ChildSettings {
  readonly label?: string;
  readonly cwd: string;
  readonly tools: readonly string[];
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
  readonly trusted?: boolean;
  readonly systemPrompt?: string;
}

export interface ChildTask extends ChildSettings {
  readonly prompt: string;
  readonly schema?: Record<string, unknown>;
  readonly forked?: boolean;
  readonly resumedFrom?: string;
  readonly forkEntries?: readonly FileEntry[];
}

export type LaunchOptions = {
  readonly prompt: string;
  readonly schema?: Record<string, unknown>;
  readonly background: boolean;
} & (
  | (ChildSettings & { readonly fork?: boolean; readonly forkEntries?: readonly FileEntry[] })
  | {
      readonly resume: string;
      readonly label?: string;
      readonly model?: string;
      readonly thinking?: ThinkingLevel;
      readonly tools?: readonly string[];
    }
);

export interface ChildProgress {
  activity?: ChildActivity;
  currentTool?: string;
  activeTools?: number;
  activityStartedAt?: number;
}

/** One bounded view of a child, for tool results, notifications, and status. */
export interface ChildResult extends ChildProgress {
  id: string;
  label?: string;
  status: ChildStatus;
  output?: string;
  error?: string;
  outputFile?: string;
  forked?: boolean;
  resumedFrom?: string;
  continuedBy?: string;
  resumable?: boolean;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  cwd?: string;
  startedAt: number;
  finishedAt?: number;
  interruptedAt?: number;
  usage?: UsageSummary;
}

export interface SubagentDetails {
  results: ChildResult[];
}

export function failed(result: ChildResult): boolean {
  return result.status === "failed" || result.status === "cancelled" || result.status === "incomplete";
}

const providerCostTotals = new WeakMap<UsageSummary, boolean>();

export function emptyUsage(): UsageSummary {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
    turns: 0,
  };
}

export function addUsage(target: UsageSummary, usage: ChildUsage): void {
  target.input += usage.input || 0;
  target.output += usage.output || 0;
  target.cacheRead += usage.cacheRead || 0;
  target.cacheWrite += usage.cacheWrite || 0;
  target.totalTokens += usage.totalTokens || 0;
  target.cost.input += usage.cost?.input || 0;
  target.cost.output += usage.cost?.output || 0;
  target.cost.cacheRead += usage.cost?.cacheRead || 0;
  target.cost.cacheWrite += usage.cost?.cacheWrite || 0;
  target.cost.total += usage.cost?.total || 0;
  const providerReported = usage.cost?.totalFromProvider === true;
  const previous = providerCostTotals.get(target);
  const aggregate = previous === undefined ? providerReported : previous && providerReported;
  providerCostTotals.set(target, aggregate);
  target.cost.totalFromProvider = aggregate;
  if (usage.cacheWrite1h !== undefined) target.cacheWrite1h = (target.cacheWrite1h || 0) + usage.cacheWrite1h;
  if (usage.reasoning !== undefined) target.reasoning = (target.reasoning || 0) + usage.reasoning;
  if (usage.imageOutput !== undefined) target.imageOutput = (target.imageOutput || 0) + usage.imageOutput;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isUsage(value: unknown): value is Usage {
  if (!value || typeof value !== "object") return false;
  const usage = value as Record<string, unknown>;
  const nonnegative = (candidate: unknown) => isFiniteNumber(candidate) && candidate >= 0;
  if (!["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((key) => nonnegative(usage[key]))) return false;
  const cost = usage.cost;
  if (!cost || typeof cost !== "object") return false;
  const costs = cost as Record<string, unknown>;
  if (!["input", "output", "cacheRead", "cacheWrite", "total"].every((key) => nonnegative(costs[key]))) return false;
  if (!["cacheWrite1h", "reasoning", "imageOutput"].every((key) => usage[key] === undefined || nonnegative(usage[key]))) return false;
  return costs.totalFromProvider === undefined || typeof costs.totalFromProvider === "boolean";
}

export function textFromMessage(message: Message): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

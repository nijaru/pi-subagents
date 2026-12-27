/** Per-run tool activity. Only timing and names cross the parent boundary. */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

type ToolEvent = Extract<AgentSessionEvent, { type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }>;

const MAX_STEPS = 6;

export interface ToolStep {
  name: string;
  startedAt: number;
  finishedAt?: number;
  failed?: boolean;
  preview?: string;
  tail?: string;
}

function isShell(name: string): boolean { return name === "bash" || name === "powershell"; }

// Previews are local and opt-in. Suppress the whole excerpt on likely credentials;
// guessing where a quoted value ends risks leaving part of it on screen.
function excerpt(value: string): string {
  if (/bearer\s|authorization:|(?:token|secret|passw(?:or)?d|api[-_]?key|credential)["']?\s*[:= ]|:\/\/[^/\s]+@|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)|PRIVATE KEY/i.test(value)) {
    return "[redacted]";
  }
  // Don't retain the backing store of a large command or output buffer.
  return Buffer.from(value).toString();
}

export class ToolActivity {
  private readonly active = new Map<string, ToolStep>();
  private readonly recent: ToolStep[] = [];
  private latest?: ToolStep;

  get current() { return this.latest; }
  get count() { return this.active.size; }
  get steps(): readonly ToolStep[] {
    return [...this.recent, ...this.active.values()].slice(-MAX_STEPS);
  }

  accept(event: ToolEvent, now: number): boolean {
    const { toolCallId: id, toolName: name } = event;
    if (event.type === "tool_execution_start") {
      const arg = isShell(name) ? event.args?.command : event.args?.path;
      this.latest = { name, startedAt: now, preview: typeof arg === "string" ? excerpt(arg.slice(0, 240)) : undefined };
      this.active.set(id, this.latest);
      return true;
    }
    const step = this.active.get(id);
    if (!step) return false;
    if (event.type === "tool_execution_update") {
      const content = event.partialResult?.content;
      // Pi's shell tools send an empty initial update before any output arrives.
      const last = Array.isArray(content) ? content.at(-1) : undefined;
      if (isShell(step.name)) {
        if (last?.type !== "text" || typeof last.text !== "string" || !last.text) return false;
        const tail = last.text.slice(-480).trimEnd();
        const line = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r"));
        step.tail = line < 0 && last.text.length > 480 ? "…" : excerpt(tail.slice(line + 1));
      }
      // Only the local inspector shows output. The public operation hasn't changed.
      return false;
    }
    step.finishedAt = now;
    step.failed = event.isError;
    this.active.delete(id);
    if (this.latest === step) this.latest = Array.from(this.active.values()).at(-1);
    this.recent.push(step);
    if (this.recent.length > MAX_STEPS) this.recent.shift();
    return true;
  }
}

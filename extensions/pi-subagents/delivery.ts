/** Completion notices and wakes at active boundaries or in an idle live session. Claim each child's wake intent once; dropped notices never consume reports. */
import type { AgentBeforeSettleEvent, BoundaryResult, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { SessionChildren } from "./children.ts";
import { waitCall } from "./reports.ts";

function notice(handles: string[]) {
  return {
    customType: "subagent-ready", display: true,
    content: `Child results ready: ${handles.join(", ")}. Collect the reports with ${waitCall(handles)}.`,
    details: { handles },
  };
}

/** Readiness announcements never contain or acknowledge the child's report. */
export class CompletionDelivery {
  private ctx?: ExtensionContext;
  private closed = false;
  private idle = false;
  private cancelScheduled?: () => void;
  private retryMs = 100;

  constructor(private readonly children: SessionChildren, private readonly wake: (message: ReturnType<typeof notice>) => void) {}

  bind(ctx: ExtensionContext): void { this.ctx = ctx; }

  refreshStatus(): void {
    if (this.closed) return;
    const count = this.children.unreadCount();
    try { this.ctx?.ui?.setStatus("subagents", count ? `${count} unread child result${count === 1 ? "" : "s"}` : undefined); } catch { /* Display is best effort. */ }
  }

  changed(): void {
    this.refreshStatus();
    this.schedule();
  }

  private schedule(retry = false): void {
    const ctx = this.ctx;
    if (this.closed || this.cancelScheduled || !this.idle || !ctx || (ctx.mode !== "tui" && ctx.mode !== "rpc") || !this.children.hasReadyWake()) return;
    const attempt = () => {
      this.cancelScheduled = undefined;
      if (this.closed || !this.idle) return;
      if (!this.ctx?.isIdle()) {
        // Manual compaction can hold the host busy without another agent boundary.
        // Keep one unref'd retry only while a ready wake is still armed.
        this.schedule(true);
        return;
      }
      const handles = this.children.takeReadyWakes();
      if (handles.length) {
        this.retryMs = 100;
        // The wake intent is already claimed; a throwing host callback must
        // not escape the timer/immediate as an uncaught exception.
        try { this.wake(notice(handles)); } catch { /* Display is best effort; reports stay retrievable. */ }
      }
    };
    if (retry) {
      const timer = setTimeout(attempt, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 1_000);
      timer.unref();
      this.cancelScheduled = () => clearTimeout(timer);
    } else {
      // Batch completions and let explicit joins or user commands claim them first.
      const immediate = setImmediate(attempt);
      this.cancelScheduled = () => clearImmediate(immediate);
    }
  }

  private clearScheduled(): void {
    this.cancelScheduled?.();
    this.cancelScheduled = undefined;
  }

  started(ctx: ExtensionContext): void {
    this.bind(ctx);
    this.idle = false;
    this.clearScheduled();
  }

  boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
    if (this.closed) return;
    this.bind(ctx);
    // Pi may retry an ordinary turn error. Only a final error or an abort revokes intent.
    if (event.outcome === "aborted" || ctx.signal?.aborted || (event.type === "agent_before_settle" && event.outcome === "error")) {
      this.children.disarm();
      return;
    }
    if (event.outcome !== "completed") return;
    // Consume intent, not the report. Even a dropped draft cannot loop.
    const handles = this.children.takeReadyWakes();
    if (!handles.length) return;
    return { entries: [...event.entries, { type: "custom_message", ...notice(handles) }], continue: true };
  }

  settled(ctx: ExtensionContext, aborted = false): void {
    if (this.closed) return;
    this.bind(ctx);
    if (aborted) this.children.disarm();
    this.idle = true;
    this.changed();
  }

  close(): void {
    this.closed = true;
    this.clearScheduled();
    try { this.ctx?.ui?.setStatus("subagents", undefined); } catch { /* Host may already be gone. */ }
  }
}

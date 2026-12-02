import type { AgentBeforeSettleEvent, AgentEndEvent, BoundaryResult, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { SessionChildren } from "./children.ts";

function notice(handles: string[]) {
  return {
    customType: "subagent-ready", display: true,
    content: `Child results ready: ${handles.join(", ")}. Read them with subagent wait; this notice does not contain their reports.`,
    details: { handles },
  };
}

/** Readiness announcements never contain or acknowledge the child's report. */
export class CompletionDelivery {
  private ctx?: ExtensionContext;
  private closed = false;
  private idle = false;
  private scheduled?: ReturnType<typeof setImmediate>;
  private readonly advertised = new Set<string>();

  constructor(private readonly children: SessionChildren, private readonly wake: (message: ReturnType<typeof notice>) => void) {}

  bind(ctx: ExtensionContext): void { this.ctx = ctx; }

  refreshStatus(): void {
    if (this.closed) return;
    const count = this.children.unreadCount();
    try { this.ctx?.ui?.setStatus("subagents", count ? `${count} unread child result${count === 1 ? "" : "s"}` : undefined); } catch { /* Display is best effort. */ }
  }

  changed(): void {
    this.refreshStatus();
    const ctx = this.ctx;
    if (this.closed || this.scheduled || !this.idle || !ctx || (ctx.mode !== "tui" && ctx.mode !== "rpc") || !this.children.hasPendingWake()) return;
    // Batch completions and let explicit joins or user commands claim them first.
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      if (this.closed || !this.idle || !this.ctx?.isIdle()) return;
      const handles = this.children.takeReadyWakes();
      if (handles.length) this.wake(notice(handles));
    });
  }

  started(ctx: ExtensionContext): void {
    this.bind(ctx);
    this.idle = false;
  }

  turnStarted(): void { this.advertised.clear(); }

  inbox() {
    if (this.closed) return [];
    const results = this.children.unread().filter((result) => !this.advertised.has(result.id));
    for (const result of results) this.advertised.add(result.id);
    return results;
  }

  ended(event: AgentEndEvent, ctx: ExtensionContext): void {
    this.bind(ctx);
    const last = event.messages.findLast((message) => message.role === "assistant");
    if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) this.children.disarm();
  }

  boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
    if (this.closed) return;
    this.bind(ctx);
    if (event.outcome !== "completed" || ctx.signal?.aborted) {
      this.children.disarm();
      return;
    }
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
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.advertised.clear();
    try { this.ctx?.ui?.setStatus("subagents", undefined); } catch { /* Host may already be gone. */ }
  }
}

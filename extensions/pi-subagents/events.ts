/** Bounded reduction of child RPC events: final answer, status, usage, and content-free activity. */
import type { StopReason, Usage } from "@earendil-works/pi-ai";
import { boundedError, truncateHeadTail, utf8Prefix, withCredentialHint } from "./format.ts";
import { MAX_STREAM_BLOCKS, MAX_STREAM_BYTES } from "./limits.ts";
import type { ChildEvent } from "./rpc.ts";
import { addUsage, emptyUsage, isUsage, textFromMessage, type ChildActivity, type ChildStatus, type UsageSummary } from "./types.ts";

export type ChildEnd =
  | { kind: "settled" }
  | { kind: "cancelled"; message?: string }
  | { kind: "failure"; message: string };

export interface ChildOutcome {
  status: ChildStatus;
  output: string;
  error?: string;
  usage?: UsageSummary;
}

export class ChildEvents {
  private blocks = new Map<number, string>();
  private streamBytes = 0;
  private streamTruncated = false;
  private open = false;
  private provider?: string;
  private model?: string;
  private streamingUsage?: Usage;
  private messageText = "";
  private priorAnswers = "";
  private stopReason?: StopReason;
  private errorMessage?: string;
  private accumulated?: UsageSummary;
  private get usage(): UsageSummary { return this.accumulated ??= emptyUsage(); }
  private tools = new Map<string, number>();
  private _activity?: ChildActivity;
  private closed = false;

  get activity(): ChildActivity | undefined { return this._activity; }
  get currentTool(): string | undefined { return this.tools.size ? [...this.tools.keys()].at(-1) : undefined; }
  get usageSnapshot(): UsageSummary | undefined {
    return this.accumulated && structuredClone(this.accumulated);
  }
  get messageModel(): string | undefined { return this.provider && this.model ? `${this.provider}/${this.model}` : undefined; }

  private note(kind?: ChildActivity): void {
    this._activity = this.tools.size ? "tool" : kind;
  }

  private orderedBlocks(): string {
    return [...this.blocks].sort(([a], [b]) => a - b).map(([, text]) => text).join("\n");
  }

  private ensureBlock(index: number): boolean {
    if (this.blocks.has(index)) return true;
    if (this.blocks.size >= MAX_STREAM_BLOCKS) {
      this.streamTruncated = true;
      return false;
    }
    this.blocks.set(index, "");
    return true;
  }

  private appendStream(index: number, delta: string): void {
    if (!this.ensureBlock(index)) return;
    const previous = this.blocks.get(index) ?? "";
    const remaining = Math.max(0, MAX_STREAM_BYTES - this.streamBytes);
    if (remaining === 0) {
      if (delta) this.streamTruncated = true;
      return;
    }
    const bytes = Buffer.byteLength(delta, "utf8");
    const next = bytes <= remaining ? delta : utf8Prefix(delta, remaining);
    if (next.length < delta.length) this.streamTruncated = true;
    if (!next) return;
    this.streamBytes += Buffer.byteLength(next, "utf8");
    this.blocks.set(index, previous + next);
  }

  private completeStream(index: number, content: string): void {
    if (!this.ensureBlock(index)) return;
    const previousBytes = Buffer.byteLength(this.blocks.get(index) ?? "", "utf8");
    const allowed = Math.max(0, MAX_STREAM_BYTES - (this.streamBytes - previousBytes));
    const next = Buffer.byteLength(content, "utf8") <= allowed ? content : utf8Prefix(content, allowed);
    if (next.length < content.length) this.streamTruncated = true;
    this.streamBytes += Buffer.byteLength(next, "utf8") - previousBytes;
    this.blocks.set(index, next);
  }

  private advanceAnswer(): void {
    if (this.stopReason === "stop" && this.messageText.trim()) {
      const answers = this.priorAnswers ? `${this.priorAnswers}\n\n${this.messageText}` : this.messageText;
      this.priorAnswers = truncateHeadTail(answers, MAX_STREAM_BYTES);
    }
    this.messageText = "";
    this.stopReason = undefined;
    this.errorMessage = undefined;
  }

  /** Returns whether visible state changed. Malformed token payloads throw. */
  accept(event: ChildEvent): boolean {
    if (this.closed) return false;
    const { activity, currentTool } = this;
    const turns = this.accumulated?.turns;
    switch (event.type) {
      case "turn_start": this.note("model"); break;
      case "message_start":
        if (event.message?.role !== "assistant") return false;
        this.advanceAnswer();
        this.blocks.clear();
        this.streamBytes = 0;
        this.streamTruncated = false;
        this.streamingUsage = undefined;
        this.open = true;
        this.note("model");
        break;
      case "message_update": {
        if (isUsage(event.usage)) this.streamingUsage = structuredClone(event.usage);
        const update = event.assistantMessageEvent;
        switch (update?.type) {
          case "text_start": {
            if (!Number.isSafeInteger(update.contentIndex) || update.contentIndex < 0) throw new Error("Child RPC emitted a malformed text block index.");
            this.ensureBlock(update.contentIndex);
            this.note("text");
            break;
          }
          case "text_delta":
            if (typeof update.delta !== "string") throw new Error("Child RPC emitted a malformed text delta.");
            if (!Number.isSafeInteger(update.contentIndex) || update.contentIndex < 0) throw new Error("Child RPC emitted a malformed text block index.");
            this.appendStream(update.contentIndex, update.delta);
            this.note("text");
            break;
          case "text_end":
            if (typeof update.content !== "string") throw new Error("Child RPC emitted malformed completed text.");
            if (!Number.isSafeInteger(update.contentIndex) || update.contentIndex < 0) throw new Error("Child RPC emitted a malformed text block index.");
            this.completeStream(update.contentIndex, update.content);
            this.note("text");
            break;
          case "thinking_start": case "thinking_delta": case "thinking_end": this.note("thinking"); break;
          case "start": case "toolcall_start": case "toolcall_delta": case "toolcall_end": this.note("model"); break;
          case "done": case "error": this.note(); break;
          default: return false;
        }
        break;
      }
      case "message_end":
        if (event.message?.role === "assistant") {
          if (!this.open) this.advanceAnswer();
          const message = event.message;
          this.open = false;
          this.blocks.clear();
          this.streamBytes = 0;
          this.streamTruncated = false;
          const meta = message as { provider?: unknown; model?: unknown };
          if (typeof meta.provider === "string" && typeof meta.model === "string") {
            this.provider = meta.provider;
            this.model = meta.model;
          }
          // Pi executes tool calls by content, even when a provider reports "stop".
          this.stopReason = message.stopReason === "stop" && Array.isArray(message.content) &&
            message.content.some(block => block?.type === "toolCall") ? "toolUse" : message.stopReason;
          this.errorMessage = boundedError(message.errorMessage);
          this.messageText = textFromMessage(message);
          this.usage.turns++;
          if (isUsage(message.usage)) addUsage(this.usage, message.usage);
          else if (this.streamingUsage) addUsage(this.usage, this.streamingUsage);
          this.streamingUsage = undefined;
          this.note();
        } else if (event.message?.role === "toolResult" && isUsage(event.message.usage)) {
          addUsage(this.usage, event.message.usage);
        } else {
          return false;
        }
        break;
      case "entry_appended":
        if (event.entry?.type !== "usage" || !isUsage(event.entry.usage)) return false;
        addUsage(this.usage, event.entry.usage);
        break;
      case "auto_retry_start": case "summarization_retry_scheduled": this.note("retry"); break;
      case "compaction_start": case "summarization_retry_attempt_start": this.note("compaction"); break;
      case "auto_retry_end": this.note(); break;
      case "compaction_end":
        if (isUsage(event.result?.usage)) addUsage(this.usage, event.result.usage);
        this.note();
        break;
      case "tool_execution_start": {
        if (typeof event.toolName === "string") {
          this.tools.set(event.toolName, (this.tools.get(event.toolName) ?? 0) + 1);
        }
        this.note("tool");
        break;
      }
      case "tool_execution_update": this.note("tool"); break;
      case "tool_execution_end": {
        if (typeof event.toolName === "string") {
          const count = this.tools.get(event.toolName) ?? 0;
          if (count > 1) this.tools.set(event.toolName, count - 1);
          else this.tools.delete(event.toolName);
        }
        this.note();
        break;
      }
      default: return false;
    }
    // Pi needs state transitions, not a progress message for every token.
    return activity !== this.activity || currentTool !== this.currentTool || turns !== this.accumulated?.turns;
  }

  private visible(): string {
    if (this.open) {
      const current = this.orderedBlocks();
      if (current) return this.streamTruncated ? `${current}\n…[stream truncated]…` : current;
    }
    return this.messageText;
  }

  /** Finalize once; freezes partial text and usage before cleanup. */
  finish(end: ChildEnd, stderrText: string): ChildOutcome {
    if (this.closed) throw new Error("Child outcome requested twice.");
    this.closed = true;
    const partial = this.visible();
    const finalMessage = this.messageText;
    if (this.open) {
      this.usage.turns++;
      if (this.streamingUsage) addUsage(this.usage, this.streamingUsage);
      this.open = false;
    }
    this.streamingUsage = undefined;
    this.blocks.clear();
    this.streamBytes = 0;
    this.streamTruncated = false;
    this.tools.clear();
    this._activity = undefined;

    let status: ChildStatus;
    let error: string | undefined;
    let output = partial;
    if (end.kind === "cancelled") {
      status = "cancelled";
      error = end.message || "Subagent cancelled.";
    } else if (end.kind === "failure") {
      status = "failed";
      error = withCredentialHint(end.message);
    } else {
      switch (this.stopReason) {
        case "stop":
          output = finalMessage;
          if (finalMessage.trim()) {
            status = "completed";
          } else {
            status = "failed";
            error = this.errorMessage || "Child produced no terminal assistant output; a final response is required.";
          }
          break;
        case "length":
          status = "incomplete";
          error = "Child reached the model output limit; response is incomplete.";
          break;
        case "error":
          status = "failed";
          error = withCredentialHint(this.errorMessage || "Child provider returned an error.");
          break;
        case "aborted":
          status = "cancelled";
          error = this.errorMessage || "Child aborted.";
          break;
        default:
          status = "failed";
          error = this.errorMessage || "Child produced no terminal assistant output; a final response is required.";
      }
    }
    if (this.priorAnswers) output = output ? `${this.priorAnswers}\n\n${output}` : this.priorAnswers;
    if (stderrText.trim()) {
      const diagnostic = boundedError(stderrText, 2048);
      error = error ? `${error}\n${diagnostic}` : diagnostic;
    }
    return {
      status,
      output,
      ...(error ? { error } : {}),
      ...(this.accumulated ? { usage: this.usageSnapshot } : {}),
    };
  }
}

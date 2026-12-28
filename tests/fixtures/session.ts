import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type AgentSessionEvent, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "../../extensions/pi-subagents/child.ts";
import { emptyUsage } from "../../extensions/pi-subagents/types.ts";

export function assistant(text: string): AssistantMessage {
  return {
    role: "assistant", api: "openai-completions", provider: "fixture", model: "model",
    content: [{ type: "text", text }], timestamp: Date.now(), stopReason: "stop",
    usage: { ...emptyUsage(), input: 3, output: 2, totalTokens: 5 },
  };
}

export function parentContext(cwd = process.cwd()) {
  const model = { provider: "fixture", id: "model", reasoning: false };
  return {
    cwd, model, tools: [], scopedModels: [], thinkingLevel: "off",
    modelRegistry: { getAvailable: () => [model], find: () => undefined },
    isProjectTrusted: () => false, getSystemPrompt: () => "PARENT_SYSTEM_SENTINEL",
    sessionManager: SessionManager.inMemory(cwd),
  } as unknown as ExtensionToolContext;
}

/** A prompt can be held until cancellation without depending on timers. */
export class FakeSession implements AgentSessionLike {
  private listener?: (event: AgentSessionEvent) => void;
  readonly started = Promise.withResolvers<string>();
  readonly release = Promise.withResolvers<void>();
  readonly corrections: string[] = [];
  aborted = false;
  disposed = false;

  constructor(private readonly hold = false) {}
  subscribe(listener: (event: AgentSessionEvent) => void) {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }
  emit(event: AgentSessionEvent) { this.listener?.(event); }
  async prompt(prompt: string) {
    this.started.resolve(prompt);
    this.emit({ type: "message_end", message: assistant(`Answer: ${prompt}`) });
    if (this.hold) await this.release.promise;
  }
  async steer(message: string) { this.corrections.push(message); return "queued"; }
  abortCompaction() {}
  abort() { this.aborted = true; this.release.resolve(); }
  dispose() { this.disposed = true; }
}

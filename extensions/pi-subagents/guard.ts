/** Loaded only in configured RPC children: blocks direct or nested tool calls outside the requested allowlist. */
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GUARD_MISSING, GUARD_STATUS, TOOLS_ENV, isMcpTool } from "./limits.ts";

// Older Pi hosts don't expose pending namespaces. Match Pi's direct-server startup budget.
const MCP_WAIT_MS = 10_000;
type PendingHost = { getPendingNamespaces?(): { namespace: { name: string }; ready: Promise<void> }[] };

async function waitForMcp(pi: ExtensionAPI & PendingHost, missing: string[], signal?: AbortSignal): Promise<void> {
  const pending = pi.getPendingNamespaces?.();
  if (!pending) {
    // Pi 1.3 has no notification for indirect tool registration.
    const deadline = Date.now() + MCP_WAIT_MS;
    while (!signal?.aborted && Date.now() < deadline && missingTools(pi, missing).length) {
      await delay(100, undefined, { signal }).catch(() => {});
    }
    return;
  }
  // Resource tools are shared across servers; named tools belong to one namespace.
  const waits = pending.filter(({ namespace }) => namespace.name.startsWith("mcp__") &&
    missing.some((name) => !name.startsWith("mcp__") || name.startsWith(`${namespace.name}__`)));
  if (!waits.length) return;
  const timeout = new AbortController();
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  try {
    await Promise.race([
      Promise.allSettled(waits.map(({ ready }) => ready)),
      delay(MCP_WAIT_MS, undefined, { signal: stop }).catch(() => {}),
    ]);
  } finally { timeout.abort(); }
}

function missingTools(pi: ExtensionAPI, requested: string[]): string[] {
  const available = new Set(pi.getActiveTools());
  for (const tool of pi.getAllTools()) {
    if (tool.exposure === "codemode" || tool.exposure === "deferred") available.add(tool.name);
  }
  return requested.filter((name) => !available.has(name));
}

export default function subagentGuard(pi: ExtensionAPI): void {
  let requested: string[] = [];
  try {
    const parsed: unknown = JSON.parse(process.env[TOOLS_ENV] ?? "[]");
    if (Array.isArray(parsed)) requested = parsed.filter((name): name is string => typeof name === "string");
  } catch { /* invalid request means empty allowlist */ }
  const allowed = new Set(requested);
  // Pi binds session_start before reading RPC commands, so this precedes get_state.
  // Configured extensions and callable tools are known here; MCP tools may still be connecting.
  pi.on("session_start", (_event, ctx) => {
    const missing = missingTools(pi, requested).filter((name) => !isMcpTool(name));
    ctx.ui.setStatus(GUARD_STATUS, missing.length ? `${GUARD_MISSING} ${missing.join(", ")}` : "ready");
  });
  // CLI extensions run before Pi's own before_agent_start hooks. agent_start is
  // awaited after the direct-server wait and loadout changes, before inference.
  pi.on("agent_start", async (_event, ctx) => {
    let missing = missingTools(pi, requested);
    if (missing.length && missing.every(isMcpTool)) {
      await waitForMcp(pi, missing, ctx.signal);
      if (ctx.signal?.aborted) return;
      missing = missingTools(pi, requested);
    }
    ctx.ui.setStatus(GUARD_STATUS, missing.length ? `${GUARD_MISSING} ${missing.join(", ")}` : "ready");
    if (missing.length) ctx.abort();
  });
  pi.on("tool_call", (event) => allowed.has(event.toolName)
    ? undefined
    : { block: true, reason: `Tool ${event.toolName} is not in this child's allowlist.` });
}

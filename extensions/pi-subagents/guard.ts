/** Loaded only in configured RPC children: blocks direct or nested tool calls outside the requested allowlist. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GUARD_STATUS, TOOLS_ENV } from "./limits.ts";

export default function subagentGuard(pi: ExtensionAPI): void {
  let requested: string[] = [];
  try {
    const parsed: unknown = JSON.parse(process.env[TOOLS_ENV] ?? "[]");
    if (Array.isArray(parsed)) requested = parsed.filter((name): name is string => typeof name === "string");
  } catch { /* invalid request means empty allowlist */ }
  const allowed = new Set(requested);
  // Pi binds session_start before reading RPC commands, so this precedes get_state.
  pi.on("session_start", (_event, ctx) => {
    const active = new Set(pi.getActiveTools());
    const missing = requested.filter((name) => !active.has(name));
    ctx.ui.setStatus(GUARD_STATUS, missing.length ? `Missing child tools: ${missing.join(", ")}` : "ready");
  });
  pi.on("tool_call", (event) => allowed.has(event.toolName)
    ? undefined
    : { block: true, reason: `Tool ${event.toolName} is not in this child's allowlist.` });
}

/** Loaded only in configured RPC children: blocks direct or nested tool calls outside the requested allowlist. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GUARD_MISSING, GUARD_STATUS, TOOLS_ENV, isMcpTool } from "./limits.ts";

export default function subagentGuard(pi: ExtensionAPI): void {
  let requested: string[] = [];
  try {
    const parsed: unknown = JSON.parse(process.env[TOOLS_ENV] ?? "[]");
    if (Array.isArray(parsed)) requested = parsed.filter((name): name is string => typeof name === "string");
  } catch { /* invalid request means empty allowlist */ }
  const allowed = new Set(requested);
  const available = (): Set<string> => {
    const names = typeof pi.getAllTools === "function"
      ? pi.getAllTools().filter((tool) => tool.exposure !== "hidden").map((tool) => tool.name)
      : pi.getActiveTools();
    return new Set(names);
  };
  const missingTools = (deferMcp: boolean): string[] => {
    const tools = available();
    return requested.filter((name) => !tools.has(name) && !(deferMcp && isMcpTool(name)));
  };
  // Pi binds session_start before reading RPC commands, so this precedes get_state.
  // Configured extensions and callable tools are known here; MCP tools may still be connecting.
  pi.on("session_start", (_event, ctx) => {
    const missing = missingTools(true);
    ctx.ui.setStatus(GUARD_STATUS, missing.length ? `${GUARD_MISSING} ${missing.join(", ")}` : "ready");
  });
  // MCP servers connect after session_start; recheck after Pi waits for them before the first model request.
  pi.on("before_agent_start", (_event, ctx) => {
    const missing = missingTools(false);
    ctx.ui.setStatus(GUARD_STATUS, missing.length ? `${GUARD_MISSING} ${missing.join(", ")}` : "ready");
    if (missing.length) ctx.abort();
  });
  pi.on("tool_call", (event) => allowed.has(event.toolName)
    ? undefined
    : { block: true, reason: `Tool ${event.toolName} is not in this child's allowlist.` });
}

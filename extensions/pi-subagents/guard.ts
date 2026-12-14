/** Loaded only in configured RPC children: blocks direct or nested tool calls outside the requested allowlist. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TOOLS_ENV } from "./limits.ts";

export default function subagentGuard(pi: ExtensionAPI): void {
  let requested: string[] = [];
  try {
    const parsed: unknown = JSON.parse(process.env[TOOLS_ENV] ?? "[]");
    if (Array.isArray(parsed)) requested = parsed.filter((name): name is string => typeof name === "string");
  } catch { /* invalid request means empty allowlist */ }
  const allowed = new Set(requested);
  pi.on("tool_call", (event) => allowed.has(event.toolName)
    ? undefined
    : { block: true, reason: `Tool ${event.toolName} is not in this child's allowlist.` });
}

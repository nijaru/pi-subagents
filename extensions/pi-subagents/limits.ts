/** Canonical resource limits. No exposed timeout budgets. */
export const MAX_CONCURRENCY = 4;
export const MAX_RETAINED = 32;
export const MAX_PROMPT_BYTES = 100 * 1024;
export const MAX_INLINE_OUTPUT_BYTES = 40 * 1024;
export const MAX_ERROR_BYTES = 8 * 1024;
export const MAX_STDERR_BYTES = 8 * 1024;
export const MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_LABEL_CHARS = 80;
export const MAX_TOOLS = 64;
export const DEPTH_ENV = "PI_SUBAGENT_DEPTH";
export const RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const TOOLS_ENV = "PI_SUBAGENT_TOOLS";
export const GUARD_STATUS = "pi-subagents:tools";
export const GUARD_MISSING = "Missing child tools:";
export const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] as const;
export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp__") || (MCP_RESOURCE_TOOLS as readonly string[]).includes(name);
}
export const STARTUP_TIMEOUT_MS = 30_000;
export const MAX_STREAM_BYTES = 2 * 1024 * 1024;
export const MAX_STREAM_BLOCKS = 1024;

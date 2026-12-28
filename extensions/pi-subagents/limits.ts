/** Canonical resource limits. No exposed timeout budgets. */
export const QUIET_WARNING_MS = 5 * 60_000;
export const MAX_CONCURRENCY = 4;
export const MAX_WORKSPACES = 16;
export const MAX_RETAINED = 32;
export const MAX_PROMPT_BYTES = 100 * 1024;
export const MAX_SCHEMA_BYTES = 16 * 1024;
export const MAX_INLINE_OUTPUT_BYTES = 40 * 1024;
export const MAX_ERROR_BYTES = 8 * 1024;
export const MAX_LABEL_CHARS = 80;
export const MAX_TOOLS = 64;
export const MAX_STREAM_BYTES = 2 * 1024 * 1024;
export const MAX_STREAM_BLOCKS = 1024;

export const BUILTIN_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"] as const;
export const BUILTIN_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
export const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] as const;
export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp__") || (MCP_RESOURCE_TOOLS as readonly string[]).includes(name);
}

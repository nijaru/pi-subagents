/** Built-in-only (lean) vs configured child selection, and POSIX crash-guard eligibility for a task. */
import type { ChildTask } from "./execution.ts";

export const BUILTIN_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
const readOnly = new Set<string>(BUILTIN_READ_TOOLS);

/** Only an isolated child limited to built-in read tools qualifies for the lean cleanup path. */
export function childProfile(task: Pick<ChildTask, "tools" | "fullConfig" | "trustProject" | "persist" | "resume">) {
  // Mutation and custom tools must run with configured hooks (for example,
  // filesystem write policy), not a bare built-in that silently bypasses them.
  const configured = task.fullConfig === true || task.trustProject === true || task.tools.some((tool) => !readOnly.has(tool));
  const savesSession = task.persist === true || task.resume !== undefined;
  return { configured, protectOnParentDeath: configured || savesSession };
}

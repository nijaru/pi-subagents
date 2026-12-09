/** Canonical resource limits and timeout budgets. These constants are the source of truth; docs summarize them. */
/** Maximum active children owned by one parent session. Admission rejects; it never queues unbounded work. */
export const MAX_CONCURRENCY = 4;
export const MAX_RETAINED_RUNS = 32;
export const MAX_OUTPUT_BYTES = 50 * 1024;
export const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
export const MAX_STDERR_BYTES = 50 * 1024;
export const MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_TASK_BYTES = 100 * 1024;
export const MAX_PROCESS_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const MAX_STARTUP_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_WAIT_MS = 300_000;
export const MAX_WAIT_MS = 600_000;
/** How long a foreground `run` blocks the parent turn before handing off to background work. */
export const DEFAULT_FOREGROUND_MS = 60_000;
export const RUNNING_PROGRESS_TEXT = "Working...";
export const DEPTH_ENV = "PI_SUBAGENT_DEPTH";
export const RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const TIMEOUT_ENV = "PI_SUBAGENT_TIMEOUT_MS";
export const STARTUP_TIMEOUT_ENV = "PI_SUBAGENT_STARTUP_TIMEOUT_MS";
export const FOREGROUND_ENV = "PI_SUBAGENT_FOREGROUND_MS";

function configuredBudget(key: string, maximum: number): number | undefined {
  const configured = Number(process.env[key]);
  return Number.isSafeInteger(configured) && configured > 0 && configured <= maximum ? configured : undefined;
}

/** Execution limits are opt-in; malformed explicit configuration is not no limit. */
export function processTimeoutMs(): number | undefined {
  if (process.env[TIMEOUT_ENV] === undefined) return undefined;
  const budget = configuredBudget(TIMEOUT_ENV, MAX_PROCESS_TIMEOUT_MS);
  if (budget === undefined) throw new Error(`${TIMEOUT_ENV} must be a positive integer at most ${MAX_PROCESS_TIMEOUT_MS}; unset it for no execution deadline.`);
  return budget;
}

/** Deadline for RPC process, model selection, tool probe, and MCP readiness. */
export function startupTimeoutMs(): number {
  return configuredBudget(STARTUP_TIMEOUT_ENV, MAX_STARTUP_TIMEOUT_MS) ?? DEFAULT_STARTUP_TIMEOUT_MS;
}

/**
 * How long a foreground `run` blocks the parent turn before the child becomes
 * background work. Deliberately independent of the child deadline: a child that
 * times out is still reported to its caller as a timed-out result.
 */
export function foregroundBudgetMs(): number {
  return configuredBudget(FOREGROUND_ENV, MAX_WAIT_MS) ?? DEFAULT_FOREGROUND_MS;
}

/** Invalid or nonzero depth fails closed. Children cannot use this extension to delegate. */
export function isChildProcess(): boolean {
  const depth = process.env[DEPTH_ENV];
  return depth !== undefined && depth !== "0";
}

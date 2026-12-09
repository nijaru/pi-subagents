/** Output/resource bounds: UTF-8-safe truncation and head/tail stderr retention shared by reports and rendering. */
import { MAX_DIAGNOSTIC_BYTES, MAX_OUTPUT_BYTES, MAX_STDERR_BYTES } from "./limits.ts";
import type { ChildResult, SubagentDetails } from "./types.ts";

/** Return a UTF-8 prefix without splitting a code point. */
export function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) low = middle;
    else high = middle - 1;
  }
  // A UTF-16 binary-search boundary can land between a surrogate pair even
  // though Buffer.byteLength reports a valid replacement sequence.
  if (low > 0 && low < value.length) {
    const last = value.charCodeAt(low - 1);
    if (last >= 0xd800 && last <= 0xdbff) low--;
  }
  return value.slice(0, low);
}

/** Return a UTF-8 suffix without splitting a code point. */
export function utf8Suffix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Buffer.byteLength(value.slice(middle), "utf8") <= maxBytes) high = middle;
    else low = middle + 1;
  }
  // A UTF-16 boundary can land between a surrogate pair.
  if (low > 0 && low < value.length) {
    const first = value.charCodeAt(low);
    if (first >= 0xdc00 && first <= 0xdfff) low++;
  }
  return value.slice(low);
}

const HEAD_TAIL_MARKER = "\n…[truncated]…\n";

/**
 * Keep both ends of over-budget text. Unlike report output, streams such as
 * stderr carry their actionable evidence at the end: the final exception and
 * stack trace, not the opening diagnostics.
 */
export function truncateHeadTail(value: string, maxBytes = MAX_STDERR_BYTES): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const markerBytes = Buffer.byteLength(HEAD_TAIL_MARKER, "utf8");
  if (maxBytes <= markerBytes) return utf8Prefix(value, maxBytes);
  const budget = maxBytes - markerBytes;
  const head = utf8Prefix(value, Math.ceil(budget / 2));
  const tail = utf8Suffix(value, budget - Buffer.byteLength(head, "utf8"));
  return head + HEAD_TAIL_MARKER + tail;
}

/**
 * Truncate output by bytes with a stable, bounded marker. This is deliberately
 * head truncation: the beginning of a subagent report contains its useful context.
 */
export function truncateOutput(value: string, maxBytes = MAX_OUTPUT_BYTES, totalBytes = Buffer.byteLength(value, "utf8")): string {
  if (totalBytes <= maxBytes) return value;
  if (maxBytes <= 0) return "";

  const markerFor = (keptBytes: number) =>
    `\n\n[Output truncated: kept ${keptBytes} of ${totalBytes} bytes.]`;
  const minimalMarker = "[Output truncated]";
  if (Buffer.byteLength(minimalMarker, "utf8") > maxBytes) return utf8Prefix(value, maxBytes);

  if (Buffer.byteLength(markerFor(0), "utf8") > maxBytes) return minimalMarker;

  // Prefix bytes plus marker bytes are monotonic, including digit boundaries.
  // Search for a fitting prefix rather than iterating a potentially oscillating
  // marker reservation. Always describe the actual UTF-8 prefix we retain.
  let low = 0;
  let high = Math.floor(maxBytes);
  let prefix = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = utf8Prefix(value, middle);
    const keptBytes = Buffer.byteLength(candidate, "utf8");
    if (keptBytes + Buffer.byteLength(markerFor(keptBytes), "utf8") <= maxBytes) {
      prefix = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return prefix + markerFor(Buffer.byteLength(prefix, "utf8"));
}

export function boundedDiagnostic(value: string | undefined, maxBytes = MAX_DIAGNOSTIC_BYTES): string | undefined {
  return value === undefined ? undefined : truncateOutput(value, maxBytes);
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function truncationFor(result: ChildResult, output: string) {
  const original = result.output ?? "";
  if (!result.outputTruncation && output === original) return undefined;
  return {
    ...result.outputTruncation,
    truncated: result.outputTruncation?.truncated || output !== original,
    originalBytes: result.outputTruncation?.originalBytes ?? Buffer.byteLength(original),
    retainedBytes: Buffer.byteLength(output),
  };
}

export function minimalChildResult(result: ChildResult): ChildResult {
  const omittedFields = (["prompt", "cwd", "tools", "sessionFile"] as const).filter((key) =>
    result[key] !== undefined || result.omittedFields?.includes(key));
  return {
    id: result.id,
    ...(result.handle === undefined ? {} : { handle: result.handle }),
    ...(result.label === undefined ? {} : { label: result.label }),
    ...(result.unread === undefined ? {} : { unread: result.unread }),
    ...(result.phase === undefined ? {} : { phase: result.phase }),
    ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
    ...(result.timeoutPhase === undefined ? {} : { timeoutPhase: result.timeoutPhase }),
    ...(result.cleanup === undefined ? {} : { cleanup: result.cleanup.status === "confirmed" ? { ...result.cleanup } : { ...result.cleanup, error: truncateOutput(result.cleanup.error, 256) } }),
    ...(result.cleanupMs === undefined ? {} : { cleanupMs: result.cleanupMs }),
    ...(result.taskFinishedAt === undefined ? {} : { taskFinishedAt: result.taskFinishedAt }),
    ...(result.deadline === undefined ? {} : { deadline: { ...result.deadline } }),
    ...(result.lastActivityAt === undefined ? {} : { lastActivityAt: result.lastActivityAt }),
    ...(result.activity === undefined ? {} : { activity: result.activity }),
    ...(result.currentTool === undefined ? {} : { currentTool: result.currentTool }),
    ...(result.interruption === undefined ? {} : { interruption: { ...result.interruption } }),
    ...(omittedFields.length ? { omittedFields } : {}),
    startedAt: result.startedAt,
    state: { ...result.state },
    outputTruncation: truncationFor(result, ""),
    stderr: "",
    usage: structuredClone(result.usage),
  };
}

/** Throw rather than silently exceed a budget too small for the required fields. */
export function boundChildResult(result: ChildResult, maxBytes: number): ChildResult {
  const minimal = minimalChildResult(result);
  if (!Number.isFinite(maxBytes) || jsonBytes(minimal) > maxBytes) {
    throw new RangeError("Child result budget cannot hold its minimal representation");
  }
  return fitChildResult(result, minimal, maxBytes);
}

/** With no wire budget, apply only the field caps to size a fair share. */
function fitChildResult(result: ChildResult, minimal: ChildResult, maxBytes?: number): ChildResult {
  let bounded = minimal;
  const addCandidate = (key: keyof ChildResult, value: unknown): boolean => {
    if (value === undefined) return false;
    const next = { ...bounded, [key]: value } as ChildResult;
    if (key === "prompt" || key === "cwd" || key === "tools" || key === "sessionFile") {
      next.omittedFields = next.omittedFields?.filter((field) => field !== key);
      if (!next.omittedFields?.length) delete next.omittedFields;
    }
    if (key === "output") next.outputTruncation = truncationFor(result, value as string);
    if (maxBytes !== undefined && jsonBytes(next) > maxBytes) return false;
    bounded = next;
    return true;
  };
  // Account for object overhead and JSON escaping rather than dropping a
  // successful report merely because its full text fills the output budget.
  const addText = (key: "output" | "prompt" | "stderr" | "errorMessage" | "model", value: string | undefined, cap: number, truncate: (value: string, budget: number) => string = truncateOutput): void => {
    if (value === undefined) return;
    let low = 0;
    let high = Math.min(cap, maxBytes ?? cap, Buffer.byteLength(value, "utf8"));
    const tryText = (budget: number) => {
      const text = truncate(value, budget);
      // For report output, a zero-byte prefix fits without adding a field.
      if (key === "output" && !text && value.length > 0) return true;
      if (!text && value.length === 0) return true;
      return key === "prompt" && value.length > 0 && text.length === 0 ? false : addCandidate(key, text);
    };
    if (tryText(high)) return;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (tryText(middle)) low = middle + 1;
      else high = middle - 1;
    }
  };
  // Primary diagnostics outrank optional recovery paths. A whole path can
  // otherwise consume every byte of a batch share and erase the failure cause.
  addText("errorMessage", result.errorMessage, 512);
  // Keep a real answer prefix before optional context can exhaust this share.
  // The envelope already carries truncation metadata; a marker is not answer text.
  addText("output", result.output, 256, utf8Prefix);
  addText("prompt", result.prompt, 256);
  addText("stderr", result.stderr, 1024, truncateHeadTail);
  // Paths must fit whole: never return a truncated resume target.
  if (result.sessionFile !== undefined) addCandidate("sessionFile", result.sessionFile);
  // Model ids are validated to 512 chars; truncating at 256 corrupted the id.
  addText("model", result.model, 2048);
  if (result.thinking !== undefined) addCandidate("thinking", result.thinking);
  if (result.tools !== undefined) addCandidate("tools", [...result.tools]);
  addCandidate("cwd", result.cwd);
  addText("output", result.output, MAX_OUTPUT_BYTES, utf8Prefix);
  // Expand context only when the report leaves room.
  addText("prompt", result.prompt, MAX_DIAGNOSTIC_BYTES);
  addText("stderr", result.stderr, MAX_DIAGNOSTIC_BYTES, truncateHeadTail);
  return bounded;
}

/** Share a byte budget fairly, redistributing the space small items don't need. */
export function allocateBudget(needs: number[], maxBytes: number): number[] {
  const allocations = needs.map(() => 0);
  const ordered = needs.map((need, index) => ({ need, index })).sort((a, b) => a.need - b.need);
  let remaining = Math.max(0, Math.floor(maxBytes));
  for (const [position, { need, index }] of ordered.entries()) {
    const share = Math.floor(remaining / (ordered.length - position));
    allocations[index] = Math.min(need, share);
    remaining -= allocations[index]!;
  }
  return allocations;
}

export function boundDetails(details: SubagentDetails, maxBytes = MAX_OUTPUT_BYTES): SubagentDetails {
  const minimalResults = details.results.map(minimalChildResult);
  const bounded: SubagentDetails = { ...details, results: minimalResults };
  const baseBytes = jsonBytes(bounded);
  // Never drop identities to satisfy an impossible caller-supplied budget.
  if (!Number.isFinite(maxBytes) || baseBytes > maxBytes) {
    throw new RangeError("Details budget cannot hold all minimal child representations");
  }
  if (baseBytes === maxBytes || minimalResults.length === 0) return bounded;
  const minima = minimalResults.map(jsonBytes);
  const available = maxBytes - baseBytes;
  if (minimalResults.length === 1) {
    bounded.results = [fitChildResult(details.results[0]!, minimalResults[0]!, minima[0]! + available)];
    return bounded;
  }
  // Size each field-capped report once. Only reports that cannot fit their
  // share need the more expensive wire-budget search.
  const candidates = details.results.map((result, index) => fitChildResult(result, minimalResults[index]!));
  const needs = candidates.map((result, index) => Math.max(0, jsonBytes(result) - minima[index]!));
  const allocations = allocateBudget(needs, available);
  bounded.results = details.results.map((result, index) => allocations[index] === needs[index]
    ? candidates[index]!
    : fitChildResult(result, minimalResults[index]!, minima[index]! + allocations[index]!));
  return bounded;
}

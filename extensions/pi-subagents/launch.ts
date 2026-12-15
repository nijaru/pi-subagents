/** Child CLI invocation, session paths, workspace checks, and child environment. */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { DEPTH_ENV, MCP_RESOURCE_TOOLS, RUN_ID_ENV, TOOLS_ENV, isMcpTool } from "./limits.ts";
import { childProfile } from "./params.ts";
import type { ChildTask } from "./types.ts";

export { MCP_RESOURCE_TOOLS, isMcpTool };

function findOnPath(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.realpathSync.native(candidate);
      }
    } catch { /* Keep searching. */ }
  }
  return undefined;
}

function nodeRuntime(): string {
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) return process.execPath;
  const node = findOnPath(process.platform === "win32" ? "node.exe" : "node");
  if (!node) throw new Error("Child RPC host requires Node.js on PATH.");
  return node;
}

/** Resolve an existing path through symlinks; a new file resolves against its real directory. */
export function canonicalSession(file: string): string {
  const resolved = path.resolve(file);
  try { return fs.realpathSync.native(resolved); }
  catch { return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)); }
}

function sessionCwd(file: string): string | undefined {
  let stats: fs.Stats;
  try { stats = fs.statSync(file); } catch { return undefined; }
  if (!stats.isFile()) throw new Error(`Child session must be a regular file: ${file}`);
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const header = JSON.parse(buffer.toString("utf8", 0, length).split("\n", 1)[0] ?? "");
      return header?.type === "session" && typeof header.cwd === "string" ? header.cwd : undefined;
    } finally { fs.closeSync(fd); }
  } catch {
    return undefined;
  }
}

/** Child environment: inherit configuration; replace parent session identity with child identity. */
export function childEnvironment(childRunId: string, cwd: string, tools: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: cwd, [DEPTH_ENV]: "1", [RUN_ID_ENV]: childRunId, [TOOLS_ENV]: JSON.stringify(tools) };
  for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_MODEL", "PI_PROVIDER", "PI_REASONING_LEVEL", "PI_INTERCOM_SESSION_ID", "PI_SUBAGENT_PASSTHROUGH_ENV"]) {
    delete env[key];
  }
  return env;
}

export function isChildProcess(): boolean {
  const depth = process.env[DEPTH_ENV]?.trim();
  return depth !== undefined && depth !== "" && depth !== "0";
}

export interface RpcInvocation {
  command: string;
  args: string[];
  configured: boolean;
  sessionFile?: string;
}

/** Unselected tools that configured extensions/codemode must not reach. */
export function excludedChildTools(selected: readonly string[]): string[] {
  const excluded = new Set<string>(["subagent", "subagent_control"]);
  if (!selected.some(isMcpTool)) {
    excluded.add("mcp__*");
    for (const name of MCP_RESOURCE_TOOLS) excluded.add(name);
  }
  return [...excluded];
}

export function getRpcInvocation(task: ChildTask, name = task.id): RpcInvocation {
  const cli = process.env.PI_SUBAGENT_CLI
    ? path.resolve(process.env.PI_SUBAGENT_CLI)
    : path.join(getPackageDir(), "dist", "cli.js");
  if (!fs.existsSync(cli)) throw new Error("Child RPC host requires an installed Pi CLI (dist/cli.js).");
  const { configured } = childProfile(task.tools, task.fullConfig, task.trustProject);
  const args = [cli, "--mode", "rpc"];
  if (configured) args.push("--extension", fileURLToPath(new URL("./guard.ts", import.meta.url)));
  else args.push("--no-extensions", "--no-mcp");

  let sessionFile: string | undefined;
  if (task.resumeFile !== undefined) {
    if (!fs.existsSync(task.resumeFile)) throw new Error(`Child session to resume does not exist: ${task.resumeFile}`);
    sessionFile = canonicalSession(task.resumeFile);
    const savedCwd = sessionCwd(sessionFile);
    if (!savedCwd) throw new Error(`Cannot verify the workspace of session ${sessionFile}.`);
    let savedRoot: string;
    try { savedRoot = fs.realpathSync.native(savedCwd); }
    catch { throw new Error(`Session workspace ${savedCwd} is no longer accessible; start a new session.`); }
    let requestedRoot: string;
    try { requestedRoot = fs.realpathSync.native(task.cwd); }
    catch { throw new Error(`Working directory ${task.cwd} is not accessible; start a new session.`); }
    if (savedRoot !== requestedRoot) {
      throw new Error(`Session workspace ${savedCwd} does not match requested cwd ${task.cwd}; resume in its original directory or start a new session.`);
    }
  } else if (task.persist === true) {
    const root = process.env.PI_SUBAGENT_SESSION_DIR
      ? path.resolve(process.env.PI_SUBAGENT_SESSION_DIR)
      : path.join(getAgentDir(), "subagents", "sessions");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    sessionFile = canonicalSession(path.join(root, `${task.id}.jsonl`));
  }

  if (sessionFile) args.push("--session", sessionFile);
  else args.push("--no-session");
  args.push("--name", name);

  if (task.tools.length) args.push("--tools", task.tools.join(","));
  else args.push("--no-tools");
  if (configured) args.push("--exclude-tools", excludedChildTools(task.tools).join(","));
  if (task.model) args.push("--model", task.model);
  if (task.thinking) args.push("--thinking", task.thinking);
  if (task.trustProject) args.push("--approve");
  return { command: nodeRuntime(), args, configured, ...(sessionFile ? { sessionFile } : {}) };
}

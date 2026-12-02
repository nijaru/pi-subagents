import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { acquireLease } from "./lease.ts";

const git = promisify(execFile);
const mutationTools = new Set(["bash", "edit", "write"]);
const repositoryGitEnv = new Set([
  // git rev-parse --local-env-vars, plus discovery overrides.
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/** Git must resolve the same checkout at validation and in the writer's shell. */
export function clearGitWorktreeEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (repositoryGitEnv.has(name) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete env[key];
  }
}

export function needsWriteWorktree(tools: readonly string[]): boolean {
  return tools.some((name) => mutationTools.has(name));
}

export interface WriteWorktree {
  readonly root: string;
  readonly gitDir: string;
}

async function inspect(cwd: string, signal?: AbortSignal): Promise<WriteWorktree | undefined> {
  // Discover the supplied directory, not an ambient Git index/worktree used by the parent.
  const env = { ...process.env, LC_ALL: "C" };
  clearGitWorktreeEnvironment(env);
  let output: string;
  try {
    ({ stdout: output } = await git("git", ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--absolute-git-dir"], {
      cwd, env, signal, maxBuffer: 64 * 1024,
    }));
  } catch (error) {
    if (signal?.aborted) throw new Error("Child launch cancelled.");
    const { code, stdout, stderr } = error as { code?: number | string; stdout?: string; stderr?: string };
    if (code === 128 && (stdout?.startsWith("false\n") || stderr?.startsWith("fatal: not a git repository"))) return;
    throw new Error(`Cannot verify Git worktree at ${cwd}: ${stderr?.trim() || (error as Error).message}`);
  }
  const [inside, root, gitDir, ...rest] = output.replace(/\r?\n$/, "").split(/\r?\n/);
  if (inside !== "true" || !root || !gitDir || rest.length) throw new Error(`Unexpected Git worktree identity at ${cwd}.`);
  return { root: await realpath(root), gitDir: await realpath(gitDir) };
}

async function sameGitDirectory(left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  const [a, b] = await Promise.all([stat(left, { bigint: true }), stat(right, { bigint: true })]);
  return a.dev === b.dev && a.ino === b.ino;
}

export async function resolveWriteWorktree(parentCwd: string, cwd: string, signal?: AbortSignal): Promise<WriteWorktree> {
  const [parent, target] = await Promise.all([inspect(parentCwd, signal), inspect(cwd, signal)]);
  if (!target) throw new Error("Children using bash, edit, or write require a separate Git worktree; use built-in read tools for read-only work.");
  if (parent && (target.root === parent.root || await sameGitDirectory(target.gitDir, parent.gitDir))) {
    throw new Error(`Child write worktree must be separate from the parent's worktree: ${parent.root}.`);
  }
  return target;
}

export function acquireWriteWorktree(worktree: WriteWorktree, runId: string): () => void {
  return acquireLease(join(worktree.gitDir, "pi-subagent-write.lock"), runId, `Git worktree ${worktree.root}`);
}

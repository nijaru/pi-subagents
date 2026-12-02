import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function createWorktrees(dir: string) {
  const parent = join(dir, "parent");
  const child = join(dir, "child checkout");
  mkdirSync(parent);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: parent, stdio: ["ignore", "ignore", "pipe"] });
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "--quiet", "--detach", child);
  return { parent, child };
}

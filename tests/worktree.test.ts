import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWriteWorktree, needsWriteWorktree, resolveWriteWorktree } from "../extensions/pi-subagents/worktree.ts";
import { createWorktrees } from "./fixtures/worktrees.ts";

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-write-worktree-"));
  try { return { dir, ...createWorktrees(dir), [Symbol.dispose]: () => fs.rmSync(dir, { recursive: true, force: true }) }; }
  catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
}

test("only built-in write-capable tools trigger worktree ownership", () => {
  for (const tool of ["bash", "edit", "write"]) expect(needsWriteWorktree(["read", tool])).toBe(true);
  expect(needsWriteWorktree(["read", "find", "web_search"])).toBe(false);
});

test("requires a Git checkout distinct from the parent, not just a different cwd", async () => {
  using f = fixture();
  const subdir = path.join(f.parent, "src");
  fs.mkdirSync(subdir);
  await expect(resolveWriteWorktree(f.parent, subdir)).rejects.toThrow("separate from the parent's worktree");
  await expect(resolveWriteWorktree(f.parent, f.dir)).rejects.toThrow("require a separate Git worktree");
  const target = await resolveWriteWorktree(f.parent, f.child);
  expect(target.root).toBe(fs.realpathSync(f.child));
  expect(await resolveWriteWorktree(f.dir, f.child)).toEqual(target);
});

test.skipIf(process.platform === "win32")("aliases and ambient Git overrides cannot select a different ownership key", async () => {
  using f = fixture();
  const alias = path.join(f.dir, "alias");
  fs.symlinkSync(f.parent, alias);
  const gitDir = process.env.GIT_DIR;
  const workTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = path.join(f.parent, ".git");
  process.env.GIT_WORK_TREE = f.parent;
  try {
    await expect(resolveWriteWorktree(f.parent, alias)).rejects.toThrow("separate from the parent's worktree");
    expect((await resolveWriteWorktree(f.parent, f.child)).root).toBe(fs.realpathSync(f.child));
  } finally {
    if (gitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = gitDir;
    if (workTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = workTree;
  }
});

test("a second process cannot own the same Git worktree until its lease is released", async () => {
  using f = fixture();
  const subdir = path.join(f.child, "tests");
  fs.mkdirSync(subdir);
  const target = await resolveWriteWorktree(f.parent, subdir);
  const release = acquireWriteWorktree(target, "first");
  const uri = new URL("../extensions/pi-subagents/worktree.ts", import.meta.url).href;
  const code = `import { acquireWriteWorktree, resolveWriteWorktree } from ${JSON.stringify(uri)};
    const worktree = await resolveWriteWorktree(${JSON.stringify(f.parent)}, ${JSON.stringify(f.child)});
    try { acquireWriteWorktree(worktree, "second")(); }
    catch (error) { console.log(error.message); process.exitCode = 4; }`;
  const contender = () => Bun.spawn([process.execPath, "--eval", code], { stdout: "pipe", stderr: "pipe" });
  try {
    const second = contender();
    const output = await new Response(second.stdout).text();
    expect(await second.exited).toBe(4);
    expect(output).toContain("is already owned");
    expect(output).toContain("pi-subagent-write.lock");
  } finally { release(); }
  expect(await contender().exited).toBe(0);
});

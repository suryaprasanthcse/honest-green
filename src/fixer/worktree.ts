import { execFile } from "node:child_process";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { promisify } from "node:util";
import { ensureDirectory, hasCode } from "../store/atomic-write.js";
import { runIdPattern, taskIdPattern } from "../store/keys.js";

export type Git = (
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) => Promise<Buffer>;
const exec = promisify(execFile);
const isolated = {
  PATH: "/usr/bin:/bin",
  HOME: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};
export const gitLocal: Git = async (args, env) => {
  const result = await exec(
    "/usr/bin/git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "credential.helper=",
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.file.allow=always",
      ...args,
    ],
    {
      env: { ...isolated, ...env },
      encoding: "buffer",
      maxBuffer: 32_000_000,
      timeout: 60_000,
    },
  );
  return result.stdout;
};
export const revisionPattern = /^[a-f0-9]{40}$/u;
export interface WorktreeOptions {
  clone: string;
  workRoot: string;
  runId: string;
  taskId: string;
  base: string;
  git: Git;
}
export interface OwnedWorktree {
  root: string;
  folder: string;
  repository: string;
  base: string;
  git: Git;
}

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}
async function checkDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  });
  if (stat === null) return false;
  if (!stat.isDirectory() || (await realpath(path)) !== path)
    throw new Error("Unsafe worktree directory");
  return true;
}

async function paths(options: WorktreeOptions): Promise<OwnedWorktree> {
  if (
    !runIdPattern.test(options.runId) ||
    !taskIdPattern.test(options.taskId) ||
    !revisionPattern.test(options.base)
  )
    throw new Error("Invalid worktree identity");
  const root = resolve(options.workRoot);
  const clone = await realpath(options.clone);
  if (inside(clone, root) || inside(root, clone))
    throw new Error("Work root and source clone must be separate");
  for (
    let ancestor = root;
    !(await checkDirectory(ancestor));
    ancestor = dirname(ancestor)
  ) {
    // Check an existing ancestor before creating anything through it.
  }
  await ensureDirectory(root);
  await checkDirectory(root);
  const name = `${options.runId}-${options.taskId}`;
  return {
    root,
    folder: join(root, name),
    repository: join(root, `${name}.git`),
    base: options.base,
    git: options.git,
  };
}

async function checkMounts(root: string): Promise<void> {
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  for (const line of mounts.split("\n")) {
    const target = line.split(" ")[4];
    if (target === undefined) continue;
    const decoded = target.replace(/\\([0-7]{3})/gu, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    if (inside(root, decoded))
      throw new Error("Unsafe mount in worktree deletion path");
  }
}

export async function removeWorktree(tree: OwnedWorktree): Promise<void> {
  if (!(await checkDirectory(tree.root))) return;
  for (const path of [tree.folder, tree.repository]) {
    const name = relative(tree.root, path);
    if (!/^[0-9]{8}T[0-9]{6}-[a-f0-9]{4}-[a-f0-9]{12}(?:\.git)?$/u.test(name))
      throw new Error("Unsafe worktree deletion path");
    if (!(await checkDirectory(path))) continue;
    await checkMounts(path);
    await rm(path, { recursive: true });
  }
}

function gitDirectory(tree: OwnedWorktree): string {
  return join(tree.repository, "worktrees", basename(tree.folder));
}
export async function intactGitMarker(tree: OwnedWorktree): Promise<boolean> {
  const marker = join(tree.folder, ".git");
  try {
    const stat = await lstat(marker);
    if (!stat.isFile() || stat.size > 4096) return false;
    return (
      (await readFile(marker, "utf8")) === `gitdir: ${gitDirectory(tree)}\n`
    );
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}
export async function openWorktree(
  options: WorktreeOptions,
): Promise<OwnedWorktree | null> {
  const tree = await paths(options);
  if (
    !(await checkDirectory(tree.folder)) ||
    !(await checkDirectory(tree.repository))
  )
    return null;
  const head = await tree.git([
    "--git-dir",
    gitDirectory(tree),
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  if (head.toString().trim() !== tree.base)
    throw new Error("Fixer worktree HEAD is not the pinned base");
  return tree;
}

export async function prepareWorktree(
  options: WorktreeOptions,
): Promise<OwnedWorktree> {
  const tree = await paths(options);
  await removeWorktree(tree);
  await tree.git(["init", "--bare", "--template=", "--", tree.repository]);
  const repo = ["--git-dir", tree.repository];
  await tree.git([...repo, "config", "core.hooksPath", "/dev/null"]);
  await tree.git([
    ...repo,
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--",
    await realpath(options.clone),
    tree.base,
  ]);
  const commit = await tree.git([
    ...repo,
    "rev-parse",
    "--verify",
    `${tree.base}^{commit}`,
  ]);
  if (commit.toString().trim() !== tree.base)
    throw new Error("Worktree base must be a commit");
  await tree.git([
    ...repo,
    "worktree",
    "add",
    "--detach",
    "--",
    tree.folder,
    tree.base,
  ]);
  return tree;
}

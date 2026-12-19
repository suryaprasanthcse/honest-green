import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  intactGitMarker,
  openWorktree,
  prepareWorktree,
  removeWorktree,
  type Git,
} from "../src/fixer/worktree.js";
it("imports a pinned base without sharing Git metadata, and removes only its own tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp4-tree-"));
  const base = "a".repeat(40);
  const clone = join(root, "clone");
  const workRoot = join(root, "work");
  try {
    await mkdir(clone);
    await mkdir(workRoot);
    const calls: string[][] = [];
    const git: Git = async (args) => {
      calls.push([...args]);
      if (args.includes("init")) await mkdir(args.at(-1)!);
      if (args.includes("worktree")) await mkdir(args.at(-2)!);
      if (args.includes("rev-parse")) return Buffer.from(`${base}\n`);
      return Buffer.alloc(0);
    };
    const options = {
      clone,
      workRoot,
      runId: "20261220T000000-a123",
      taskId: "abcdefabcdef",
      base,
      git,
    };
    expect(await openWorktree(options)).toBeNull();
    const tree = await prepareWorktree(options);
    expect(
      calls.some((args) => args.includes("--detach") && args.includes(base)),
    ).toBe(true);
    expect(
      calls.some((args) => args.includes("fetch") && args.includes(clone)),
    ).toBe(true);
    expect(await openWorktree(options)).toEqual(tree);
    await expect(removeWorktree({ ...tree, folder: clone })).rejects.toThrow(
      /unsafe/i,
    );
    await expect(
      openWorktree({
        ...options,
        git: async () => Buffer.from("b".repeat(40)),
      }),
    ).rejects.toThrow(/HEAD/);
    const marker = join(tree.folder, ".git");
    expect(await intactGitMarker(tree)).toBe(false);
    await writeFile(marker, "x".repeat(4097));
    expect(await intactGitMarker(tree)).toBe(false);
    await rm(marker);
    await symlink(clone, marker);
    expect(await intactGitMarker(tree)).toBe(false);
    await removeWorktree(tree);
    expect(await openWorktree(options)).toBeNull();
    await symlink(clone, tree.folder);
    await expect(removeWorktree(tree)).rejects.toThrow(/outside|unsafe/i);
    await expect(
      prepareWorktree({ ...options, taskId: "../clone" }),
    ).rejects.toThrow();
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(root, "redirected"));
    await expect(
      prepareWorktree({
        ...options,
        workRoot: join(root, "redirected", "new"),
      }),
    ).rejects.toThrow(/unsafe/i);
    await expect(
      import("node:fs/promises").then(({ lstat }) =>
        lstat(join(outside, "new")),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

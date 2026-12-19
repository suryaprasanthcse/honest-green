import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { join, sep } from "node:path";
import { hasCode } from "../store/atomic-write.js";
import { gitLocal, type Git } from "../fixer/worktree.js";
import { patchFacts } from "../fixer/patch.js";
import { projectPath } from "./coverage.js";
import { secretPath } from "./sandbox.js";

export interface Captured {
  base_sha: string;
  head_sha: string;
  tree_sha: string;
  diff_sha256: string;
}
function checkedPaths(raw: Buffer) {
  if (!isUtf8(raw)) throw new Error("Witness tree has a non-UTF-8 path");
  const entries = raw.toString().split("\0");
  if (entries.pop() !== "") throw new Error("Invalid Git tree listing");
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (
      tab === -1 ||
      !/^100(?:644|755) blob [a-f0-9]{40}$/u.test(entry.slice(0, tab))
    )
      throw new Error("Witness only materializes regular Git files");
    if (
      !projectPath(path) ||
      secretPath(path) ||
      path.split("/").includes(".git")
    )
      throw new Error("Witness tree contains a protected or unsafe path");
  }
}

export async function prepareTrees(
  root: string,
  clone: string,
  patch: Captured,
  diff: Buffer,
  git: Git = gitLocal,
) {
  const gitDir = join(root, "objects.git");
  const patchFile = join(root, "captured.diff");
  const repo = (args: string[], index?: string) =>
    git(
      ["--git-dir", gitDir, ...args],
      index ? { GIT_INDEX_FILE: index } : undefined,
    );
  const base = patch.base_sha;
  const head = patch.tree_sha;
  await git(["init", "--bare", "--template=", "--", gitDir]);
  await repo([
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--",
    clone,
    base,
  ]);
  await checkedTree(base);
  const index = join(root, "head-index");
  await repo(["read-tree", `${base}^{commit}`], index);
  await writeFile(patchFile, diff, { mode: 0o600 });
  await repo(
    ["apply", "--cached", "--binary", "--whitespace=nowarn", "--", patchFile],
    index,
  );
  const computed = (await repo(["write-tree"], index)).toString().trim();
  if (computed !== head)
    throw new Error("Captured patch does not reproduce the P7 Git tree");
  await checkedTree(head);

  async function checkedTree(revision: string) {
    checkedPaths(await repo(["ls-tree", "-r", "-z", revision]));
  }
  const diffFlags = ["--no-renames", "--no-ext-diff", "--no-textconv"];
  const raw = await repo(["diff", "--raw", "-z", ...diffFlags, base, head]);
  const unified = await repo(["diff", "--binary", ...diffFlags, base, head]);
  const facts = patchFacts(raw.toString(), unified.toString());
  return {
    facts,
    async checkout(revision: "base" | "head", folder: string) {
      await mkdir(folder, { mode: 0o700 });
      const file = `${folder}.index`;
      await repo(["read-tree", revision === "base" ? base : head], file);
      await repo(
        [
          "--work-tree",
          folder,
          "checkout-index",
          "--all",
          `--prefix=${folder}${sep}`,
        ],
        file,
      );
    },
    async source(revision: "base" | "head", file: string) {
      const tree = revision === "base" ? base : head;
      const paths = await repo([
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        tree,
        "--",
        file,
      ]);
      if (!paths.length) return null;
      return repo(["show", `${tree}:${file}`]);
    },
    async diffFor(file: string) {
      return (
        await repo([
          "--literal-pathspecs",
          "diff",
          "--unified=0",
          ...diffFlags,
          base,
          head,
          "--",
          file,
        ])
      ).toString();
    },
  };
}
export type WitnessTrees = Awaited<ReturnType<typeof prepareTrees>>;

export function touchesTests(file: string) {
  return (
    file === "tests" || file.startsWith("tests/") || file === "conftest.py"
  );
}
export async function overlayBaseTests(base: string, head: string) {
  for (const path of ["tests", "conftest.py"]) {
    const dest = join(head, path);
    await rm(dest, { recursive: true, force: true });
    await cp(join(base, path), dest, {
      recursive: true,
      errorOnExist: true,
    }).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}

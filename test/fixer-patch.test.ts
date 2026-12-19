import { expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitLocal, prepareWorktree } from "../src/fixer/worktree.js";
import { capturePatch, inspectPatch, patchFacts } from "../src/fixer/patch.js";
const limits = {
  allowed_paths: ["arrow/locales.py"],
  max_changed_lines: 60,
  max_files: 1,
  max_hunks: 12,
};
const path = "arrow/locales.py";
const raw = (status = "M", name = path, mode = "100644") =>
  `:100644 ${mode} 123 ab4 ${status}\0${name}\0`;
const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n";
it("refuses an ignored created file as R08 using real /usr/bin/git", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp4-ignored-patch-"));
  const clone = join(root, "clone");
  await mkdir(clone);
  const git = (
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
  ) => gitLocal(args, env);
  try {
    await git(["init", "-q", clone]);
    await writeFile(join(clone, ".gitignore"), "arrow/locales.py\n");
    await git(["-C", clone, "add", ".gitignore"]);
    await git([
      "-C",
      clone,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "initial",
    ]);
    const base = (await git(["-C", clone, "rev-parse", "HEAD"]))
      .toString()
      .trim();
    const tree = await prepareWorktree({
      clone,
      workRoot: join(root, "work"),
      runId: "20261220T000000-a111",
      taskId: "abc012abc012",
      base,
      git,
    });
    await mkdir(join(tree.folder, "arrow"));
    await writeFile(join(tree.folder, path), "new\n");
    const result = await capturePatch({
      tree,
      limits,
      taskId: "abc012abc012",
      identity: { name: "Test", email: "test@example.invalid" },
      finishedAt: "2026-12-20T00:00:00Z",
    });
    expect(result.kind).toBe("refused");
    if (result.kind === "refused")
      expect(result.codes).toContain("R08_UNRELATED_FILE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("computes a patch using NUL-delimited paths and added-line suppression only", () => {
  const facts = patchFacts(raw(), diff.replace("-old", "-noqa"));
  expect(facts).toMatchObject({
    files: [path],
    hunks: 1,
    added: 1,
    deleted: 1,
  });
  expect(inspectPatch(facts, limits)).toEqual([]);
  expect(
    inspectPatch(patchFacts(raw(), diff.replace("+new", "+# nOqA")), limits),
  ).toEqual(["R10_SUPPRESSION_ADDED"]);
});
it.each([
  raw("A"),
  raw("D"),
  raw("M", path, "100755"),
  raw("M", path, "120000"),
  raw("M", path, "160000"),
  raw("M", "arrow/other.py"),
  raw("M", `${path}\n`),
])("refuses path, type, mode and status changes", (header) => {
  expect(inspectPatch(patchFacts(header, diff), limits)).toContain(
    "R08_UNRELATED_FILE",
  );
});
it.each([
  "# mypy: ignore-errors",
  "# flake8: skip-file",
  "# pylint: disable=foo",
  "# pragma: no cover",
  "# noseC",
])("detects suppression on an added line: %s", (line) => {
  expect(
    inspectPatch(patchFacts(raw(), diff.replace("+new", `+${line}`)), limits),
  ).toContain("R10_SUPPRESSION_ADDED");
});
it("refuses an empty patch and accumulates unrelated/frozen/suppression/size reasons", () => {
  expect(inspectPatch(patchFacts("", ""), limits)).toEqual(["R16_EMPTY_PATCH"]);
  expect(
    inspectPatch(
      patchFacts(
        raw("M", "tests/a.py") + raw(),
        diff.replace("+new", "+# TYPE: ignore"),
      ),
      { ...limits, max_hunks: 0 },
    ),
  ).toEqual([
    "R08_UNRELATED_FILE",
    "R09_FROZEN_FILE",
    "R12_DIFF_TOO_LARGE",
    "R10_SUPPRESSION_ADDED",
  ]);
  expect(
    inspectPatch(patchFacts(raw(), "GIT binary patch\n"), limits),
  ).toContain("R08_UNRELATED_FILE");
  expect(() => patchFacts("broken\0", "")).toThrow(/malformed/i);
  expect(() => patchFacts("broken", "")).toThrow(/malformed/i);
  expect(() => patchFacts("broken\0arrow/locales.py\0", "")).toThrow(
    /malformed/i,
  );
  expect(() => patchFacts(raw().replace(path, ""), "")).toThrow(/malformed/i);
});

import { isUtf8 } from "node:buffer";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { frozen } from "../picker/eligibility.js";
import type { TaskIr } from "../picker/task-ir.js";
import { sha256 } from "../store/canonical-json.js";
import { hasCode } from "../store/atomic-write.js";
import {
  intactGitMarker,
  revisionPattern,
  type OwnedWorktree,
} from "./worktree.js";

export type PatchRefusal =
  | "R16_EMPTY_PATCH"
  | "R08_UNRELATED_FILE"
  | "R09_FROZEN_FILE"
  | "R12_DIFF_TOO_LARGE"
  | "R10_SUPPRESSION_ADDED";
export interface PatchFacts {
  files: string[];
  added: number;
  deleted: number;
  hunks: number;
  unsupported: boolean;
  suppression: boolean;
}
type Limits = Pick<
  TaskIr["limits"],
  "allowed_paths" | "max_changed_lines" | "max_files" | "max_hunks"
>;
const suppression =
  /\b(?:(?:nosonar|noqa|type:\s*ignore|pragma:\s*no cover|pylint:\s*disable|pyright:\s*ignore|ruff:\s*noqa|fmt:\s*(?:off|skip)|nosec)\b|(?:mypy|flake8):)/iu;

function parseRaw(raw: string, facts: PatchFacts) {
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 2)
    throw new Error("Malformed Git raw diff");
  for (let index = 0; index < fields.length; index += 2) {
    const header = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/u.exec(
      fields[index]!,
    );
    const path = fields[index + 1]!;
    if (!header || !path) throw new Error("Malformed Git raw diff entry");
    facts.files.push(path);
    const mode = header[1];
    if (
      header[3] !== "M" ||
      mode !== header[2] ||
      (mode !== "100644" && mode !== "100755")
    )
      facts.unsupported = true;
  }
}

export function patchFacts(raw: string, diff: string): PatchFacts {
  const facts: PatchFacts = {
    files: [],
    added: 0,
    deleted: 0,
    hunks: 0,
    unsupported: false,
    suppression: false,
  };
  parseRaw(raw, facts);
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) {
      facts.hunks++;
      inHunk = true;
    }
    if (line === "GIT binary patch" || line.startsWith("Binary files "))
      facts.unsupported = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      facts.added++;
      facts.suppression ||= suppression.test(line.slice(1));
    }
    if (line.startsWith("-")) facts.deleted++;
  }
  return facts;
}

export function inspectPatch(
  facts: PatchFacts,
  limits: Limits,
): PatchRefusal[] {
  const codes: PatchRefusal[] = [];
  if (!facts.files.length) codes.push("R16_EMPTY_PATCH");
  if (
    facts.unsupported ||
    facts.files.some((file) => !limits.allowed_paths.includes(file))
  )
    codes.push("R08_UNRELATED_FILE");
  if (facts.files.some(frozen)) codes.push("R09_FROZEN_FILE");
  if (
    facts.files.length > limits.max_files ||
    facts.hunks > limits.max_hunks ||
    facts.added + facts.deleted > limits.max_changed_lines
  )
    codes.push("R12_DIFF_TOO_LARGE");
  if (facts.suppression) codes.push("R10_SUPPRESSION_ADDED");
  return codes;
}

export interface CaptureOptions {
  tree: OwnedWorktree;
  limits: Limits;
  taskId: string;
  identity: { name: string; email: string };
  finishedAt: string;
  cannotFix?: boolean;
  retainRefusedSnapshot?: boolean;
}
async function removeIndex(path: string) {
  await unlink(path).catch((error: unknown) => {
    if (!hasCode(error, "ENOENT")) throw error;
  });
}
function verifiedSha(bytes: Buffer): string {
  const value = bytes.toString().trim();
  if (!revisionPattern.test(value)) throw new Error("Invalid Git object ID");
  return value;
}

export async function capturePatch(input: CaptureOptions) {
  const { tree } = input;
  if (!(await intactGitMarker(tree)))
    return {
      kind: "refused" as const,
      codes: ["R08_UNRELATED_FILE" as const],
      diff: Buffer.alloc(0),
    };
  const index = join(tree.repository, "hg-capture-index");
  const env = { GIT_INDEX_FILE: index };
  const git = (args: string[], extra?: Record<string, string>) =>
    tree.git(
      [
        "--git-dir",
        tree.repository,
        "--work-tree",
        tree.folder,
        "-C",
        tree.folder,
        ...args,
      ],
      { ...env, ...extra },
    );
  await removeIndex(index);
  await removeIndex(`${index}.lock`);
  try {
    await git(["read-tree", tree.base]);
    await git(["add", "-A", "-f", "--", "."]);
    const raw = await git([
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-renames",
      tree.base,
    ]);
    const diff = await git([
      "diff",
      "--cached",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      tree.base,
    ]);
    const facts = patchFacts(raw.toString("utf8"), diff.toString("utf8"));
    facts.unsupported ||= !isUtf8(raw) || !isUtf8(diff);
    const codes = inspectPatch(facts, input.limits);
    if (codes.length && !input.retainRefusedSnapshot)
      return { kind: "refused" as const, codes, facts, diff };
    if (input.cannotFix && !codes.length)
      return {
        kind: "error" as const,
        codes: ["E03_FIXER_FAILED"],
        facts,
        diff,
      };
    const treeSha = verifiedSha(await git(["write-tree"]));
    const date = `@${Math.floor(Date.parse(input.finishedAt) / 1000)} +0000`;
    const headSha = verifiedSha(
      await git(
        [
          "commit-tree",
          treeSha,
          "-p",
          tree.base,
          "-m",
          `Honest Green fix ${input.taskId}`,
        ],
        {
          GIT_AUTHOR_NAME: input.identity.name,
          GIT_COMMITTER_NAME: input.identity.name,
          GIT_AUTHOR_EMAIL: input.identity.email,
          GIT_COMMITTER_EMAIL: input.identity.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
      ),
    );
    if (!codes.length)
      await git(["update-ref", "refs/honest-green/patch", headSha]);
    const snapshot = {
      kind: "captured" as const,
      base_sha: tree.base,
      head_sha: headSha,
      tree_sha: treeSha,
      diff_sha256: sha256(diff),
      files: facts.files,
      hunks: facts.hunks,
      lines_added: facts.added,
      lines_deleted: facts.deleted,
    };
    if (codes.length)
      return { kind: "refused" as const, codes, facts, diff, snapshot };
    return { ...snapshot, diff };
  } finally {
    await removeIndex(index);
  }
}

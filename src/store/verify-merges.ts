import { isDigest } from "./canonical-json.js";
import type { RunEvent } from "./event-types.js";
import {
  isBranch,
  isCommitSha,
  isFork,
  type CommitRecord,
  type MainScope,
  type VerificationEvidence,
} from "./evidence-types.js";

function mainScope(events: readonly RunEvent[]): MainScope | undefined {
  const start = events.find(({ event }) => event === "run.start")?.data;
  const end = events.filter(({ event }) => event === "run.end").at(-1)
    ?.data.main_end_sha;
  if (
    !start ||
    !isCommitSha(start.main_start_sha) ||
    !isCommitSha(end) ||
    !isFork(start.fork) ||
    !isBranch(start.branch)
  )
    return;
  return {
    fork: start.fork,
    branch: start.branch,
    start: start.main_start_sha,
    end,
  };
}

function mergedVerdicts(
  events: readonly RunEvent[],
): Map<string, string> | undefined {
  const result = new Map<string, string>();
  const shas = new Set<string>();
  for (const { event, data } of events) {
    if (event !== "task.verdict" || data.verdict !== "MERGED") continue;
    if (
      !isDigest(data.merge_idem) ||
      !isCommitSha(data.merge_sha) ||
      result.has(data.merge_idem) ||
      shas.has(data.merge_sha)
    )
      return;
    result.set(data.merge_idem, data.merge_sha);
    shas.add(data.merge_sha);
  }
  return result;
}

// Git trailers are a final paragraph, possibly with folded continuation lines.
function trailers(message: string): string[] {
  const paragraph =
    message
      .trimEnd()
      .split(/\r?\n[\t ]*\r?\n/u)
      .at(-1) ?? "";
  return paragraph.split(/\r?\n/u);
}

function matchCommit(
  commit: CommitRecord,
  remaining: Map<string, string>,
): boolean {
  const fields = trailers(commit.message);
  const keys = fields.filter((field) => /^Honest-Green-Key:/iu.test(field));
  if (keys.length === 0) return true;
  if (
    keys.length !== 1 ||
    fields.some((field) => /^Co-Authored-By\s*:/iu.test(field))
  )
    return false;
  const key = keys[0]!.slice(keys[0]!.indexOf(":") + 1).trim();
  if (remaining.get(key) !== commit.sha) return false;
  return remaining.delete(key);
}

export async function verifyMerges(
  events: readonly RunEvent[],
  evidence: VerificationEvidence,
): Promise<boolean> {
  const scope = mainScope(events);
  const expected = mergedVerdicts(events);
  if (!scope || !expected) return false;
  const commits = await evidence.mainCommits(scope);
  return (
    commits.every((commit) => matchCommit(commit, expected)) &&
    expected.size === 0
  );
}

import { isObject, sha256 } from "./canonical-json.js";
import { isCommitSha } from "./evidence-types.js";

export const isCloudPrId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
export function cloudPrSnapshotId(
  key: number | string,
  uuid: string,
  sha: string,
  time: string,
) {
  return `pr-snapshot:${sha256([key, uuid, sha, time].join("\n"))}`;
}

// Cloud exposes a PR UUID, not an analysis UUID, in this endpoint.
export function cloudPrAnalysis(row: Record<string, unknown>) {
  const { pullRequestId, commit, analysisDate, key } = row;
  if (!isCloudPrId(pullRequestId)) return null;
  if (
    !isObject(commit) ||
    !isCommitSha(commit.sha) ||
    typeof analysisDate !== "string" ||
    typeof key !== "string"
  )
    return null;
  return {
    id: cloudPrSnapshotId(key, pullRequestId, commit.sha, analysisDate),
    revision: commit.sha,
    time: analysisDate,
  };
}

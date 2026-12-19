export interface MainScope {
  fork: string;
  branch: string;
  start: string;
  end: string;
}
export interface CommitRecord {
  sha: string;
  message: string;
}
export interface PullRequestRef {
  fork: string;
  number: number;
}
export interface PullRequestRecord {
  headSha: string;
  body: string;
  createdAt: string;
  mergeSha: string | null;
  mergedAt: string | null;
}
export interface AnalysisRef {
  project: string;
  scope: "pr" | "main";
  id: string;
  prNumber?: number;
  branch?: string;
}
export interface AnalysisRecord {
  id: string;
  revision: string;
  time: string;
}
export interface VerificationEvidence {
  mainCommits(scope: MainScope): Promise<CommitRecord[]>;
  pullRequest(ref: PullRequestRef): Promise<PullRequestRecord>;
  analysis(ref: AnalysisRef): Promise<AnalysisRecord | null>;
}

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
}
export function isFork(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[\w-]+\/[\w.-]+$/u.test(value) &&
    !value.endsWith("/.") &&
    !value.endsWith("/..")
  );
}
export function isBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[\w.-]+(?:\/[\w.-]+)*$/u.test(value) &&
    !value.includes("..")
  );
}

import { isObject } from "./canonical-json.js";
import { cloudPrAnalysis } from "./sonar-pr-identity.js";
import {
  isBranch,
  isCommitSha,
  isFork,
  type AnalysisRecord,
  type AnalysisRef,
  type CommitRecord,
  type MainScope,
  type PullRequestRef,
  type VerificationEvidence,
} from "./evidence-types.js";

export interface RemoteOptions {
  fetch: typeof fetch;
  githubToken?: string;
  sonarToken?: string;
}
type ReadApi = (path: string) => Promise<Record<string, unknown>>;

function api(fetcher: typeof fetch, host: string, token?: string): ReadApi {
  return async (path) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetcher(`${host}${path}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(`Evidence service returned HTTP ${response.status}`);
    const value: unknown = await response.json();
    if (!isObject(value)) throw new Error("Invalid evidence response");
    return value;
  };
}

function repoPath(fork: string): string {
  if (!isFork(fork)) throw new Error("Invalid fork");
  return `/repos/${fork}`;
}

async function commitAt(read: ReadApi, repo: string, sha: string) {
  const record = await read(`${repo}/commits/${sha}`);
  const first: unknown = Array.isArray(record.parents)
    ? record.parents[0]
    : undefined;
  if (
    record.sha !== sha ||
    !isObject(record.commit) ||
    typeof record.commit.message !== "string" ||
    !Array.isArray(record.parents)
  ) {
    throw new Error("Invalid GitHub commit response");
  }
  if (first !== undefined && (!isObject(first) || !isCommitSha(first.sha)))
    throw new Error("Invalid first parent");
  return {
    sha,
    message: record.commit.message,
    parent: first?.sha as string | undefined,
  };
}

async function branchHead(
  read: ReadApi,
  repo: string,
  branch: string,
): Promise<string> {
  if (!isBranch(branch)) throw new Error("Invalid branch");
  const data = await read(`${repo}/branches/${encodeURIComponent(branch)}`);
  if (!isObject(data.commit) || !isCommitSha(data.commit.sha))
    throw new Error("Missing main branch head");
  return data.commit.sha;
}

async function mainCommits(
  read: ReadApi,
  scope: MainScope,
): Promise<CommitRecord[]> {
  if (!isCommitSha(scope.start) || !isCommitSha(scope.end))
    throw new Error("Invalid main span");
  const repo = repoPath(scope.fork);
  const records: CommitRecord[] = [];
  let sha: string | undefined = await branchHead(read, repo, scope.branch);
  let inSpan = false;
  for (let count = 0; sha !== undefined && count < 10_000; count += 1) {
    if (sha === scope.end) inSpan = true;
    if (inSpan && sha === scope.start) return records;
    const record = await commitAt(read, repo, sha);
    if (inSpan) records.push({ sha, message: record.message });
    sha = record.parent;
  }
  throw new Error(
    "Recorded main span is not on the configured first-parent branch or is too long",
  );
}

async function pullRequest(read: ReadApi, ref: PullRequestRef) {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0)
    throw new Error("Invalid PR number");
  const data = await read(`${repoPath(ref.fork)}/pulls/${ref.number}`);
  if (
    data.number !== ref.number ||
    !isObject(data.head) ||
    !isCommitSha(data.head.sha) ||
    typeof data.body !== "string" ||
    typeof data.created_at !== "string"
  ) {
    throw new Error("Incomplete GitHub PR response");
  }
  if (data.merged_at === null)
    return {
      headSha: data.head.sha,
      body: data.body,
      createdAt: data.created_at,
      mergeSha: null,
      mergedAt: null,
    };
  if (typeof data.merged_at !== "string" || !isCommitSha(data.merge_commit_sha))
    throw new Error("Incomplete GitHub merge response");
  return {
    headSha: data.head.sha,
    body: data.body,
    createdAt: data.created_at,
    mergeSha: data.merge_commit_sha,
    mergedAt: data.merged_at,
  };
}

function analysisRecord(
  id: unknown,
  revision: unknown,
  time: unknown,
): AnalysisRecord | null {
  if (
    typeof id !== "string" ||
    !isCommitSha(revision) ||
    typeof time !== "string"
  )
    return null;
  return { id, revision, time };
}

async function prAnalysis(
  read: ReadApi,
  ref: AnalysisRef,
): Promise<AnalysisRecord | null> {
  const query = new URLSearchParams({ project: ref.project });
  const data = await read(`/api/project_pull_requests/list?${query}`);
  if (!Array.isArray(data.pullRequests))
    throw new Error("Invalid SonarQube PR analysis response");
  const matches: unknown[] = data.pullRequests.filter(
    (item: unknown) => isObject(item) && item.key === String(ref.prNumber),
  );
  const [record] = matches;
  if (matches.length !== 1 || !isObject(record) || !isObject(record.commit))
    return null;
  if (ref.id.startsWith("pr-snapshot:")) {
    const snapshot = cloudPrAnalysis(record);
    return snapshot?.id === ref.id ? snapshot : null;
  }
  if (record.analysisId !== ref.id) return null;
  return analysisRecord(
    record.analysisId,
    record.commit.sha,
    record.analysisDate,
  );
}

async function mainAnalysis(
  read: ReadApi,
  ref: AnalysisRef,
): Promise<AnalysisRecord | null> {
  if (!ref.branch || !isBranch(ref.branch))
    throw new Error("No analysis branch configured");
  for (let page = 1; page <= 100; page += 1) {
    const query = new URLSearchParams({
      project: ref.project,
      branch: ref.branch,
      p: String(page),
      ps: "100",
    });
    const data = await read(`/api/project_analyses/search?${query}`);
    if (!Array.isArray(data.analyses))
      throw new Error("Invalid SonarQube main analysis response");
    const match: unknown = data.analyses.find(
      (item: unknown) => isObject(item) && item.key === ref.id,
    );
    if (isObject(match))
      return analysisRecord(match.key, match.revision, match.date);
    if (data.analyses.length < 100) return null;
  }
  throw new Error("SonarQube analysis pagination limit exceeded");
}

export function createRemoteEvidence(
  options: RemoteOptions,
): VerificationEvidence {
  const github = api(
    options.fetch,
    "https://api.github.com",
    options.githubToken,
  );
  const sonar = api(options.fetch, "https://sonarcloud.io", options.sonarToken);
  return {
    mainCommits: (scope) => mainCommits(github, scope),
    pullRequest: (ref) => pullRequest(github, ref),
    analysis: (ref) =>
      ref.scope === "pr" ? prAnalysis(sonar, ref) : mainAnalysis(sonar, ref),
  };
}

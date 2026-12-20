import { policy } from "../config/policy.js";
import { isObject } from "../store/canonical-json.js";
import { isCommitSha } from "../store/evidence-types.js";
import { strictJson } from "../gatekeeper/strict-json.js";
import { cloudPrAnalysis, isCloudPrId } from "../store/sonar-pr-identity.js";
import {
  bool,
  conditionSchema,
  count,
  decode,
  gateStatus,
  list,
  one,
  positive,
  sonarSchema,
  text,
  timestamp,
  type Sonar,
} from "../gatekeeper/schema.js";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const wallClock: Clock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
export class SonarTimeout extends Error {
  constructor() {
    super("E06_SONAR_TIMEOUT");
  }
}

class SonarHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("SonarQube request failed");
    this.status = status;
  }
}

function object(value: unknown) {
  return decode(isObject, value);
}
function rows(value: unknown) {
  return decode(list(isObject), value);
}

export function createSonar(
  project: string,
  fetcher: typeof fetch = globalThis.fetch,
  token?: string,
) {
  decode(text, project);
  async function get(path: string, query: Record<string, string>) {
    const url = new URL(path, "https://sonarcloud.io");
    url.search = new URLSearchParams(query).toString();
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetcher(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new SonarHttpError(response.status);
    return object(strictJson(await response.text()));
  }
  const branch = policy.mainBranch;
  return {
    project,
    prs: () => get("/api/project_pull_requests/list", { project }),
    gate: (pr: number) =>
      get("/api/qualitygates/project_status", {
        projectKey: project,
        pullRequest: String(pr),
      }),
    prIssues: (pr: number) =>
      get("/api/issues/search", {
        componentKeys: project,
        pullRequest: String(pr),
        issueStatuses: "OPEN,CONFIRMED",
        ps: "1",
      }),
    analyses: () =>
      get("/api/project_analyses/search", {
        project,
        branch,
        p: "1",
        ps: "100",
      }),
    issue: (key: string) =>
      get("/api/issues/search", {
        componentKeys: project,
        branch,
        issues: key,
      }),
    async mainIssues() {
      const first = await get("/api/issues/search", {
        componentKeys: project,
        branch,
        issueStatuses: "OPEN,CONFIRMED",
        ps: "500",
        p: "1",
      });
      const pageTotal = (value: unknown, page: number) => {
        const data = object(value);
        const total = decode(count, data.total);
        const paging = object(data.paging);
        const rowsOnPage = rows(data.issues).length;
        const expected = Math.min(500, Math.max(0, total - (page - 1) * 500));
        if (
          paging.total !== total ||
          paging.pageIndex !== page ||
          decode(positive, data.ps) !== 500 ||
          rowsOnPage !== expected
        )
          throw new Error("Inconsistent Sonar issue page");
        return total;
      };
      const total = pageTotal(first, 1);
      const pages = [first];
      for (let page = 2; page <= Math.ceil(total / 500); page += 1) {
        const next = await get("/api/issues/search", {
          componentKeys: project,
          branch,
          issueStatuses: "OPEN,CONFIRMED",
          ps: "500",
          p: String(page),
        });
        if (pageTotal(next, page) !== total)
          throw new Error("Changed Sonar issue total");
        pages.push(next);
      }
      const issues = pages.flatMap((page) => rows(object(page).issues));
      if (issues.length !== total)
        throw new Error("Incomplete Sonar issue pages");
      return { ...first, issues };
    },
  };
}
export type SonarService = ReturnType<typeof createSonar>;

function pendingRevision(row: Record<string, unknown>) {
  if (!("commit" in row)) return undefined;
  const commit = object(row.commit);
  if (!("sha" in commit)) return undefined;
  if (!isCommitSha(commit.sha))
    throw new Error("Invalid Sonar PR analysis identity");
  return commit.sha;
}

function pendingTime(row: Record<string, unknown>) {
  if (!("analysisDate" in row)) return undefined;
  if (!timestamp(row.analysisDate))
    throw new Error("Invalid Sonar PR analysis identity");
  return row.analysisDate;
}

function pendingStatus(row: Record<string, unknown>) {
  if (!("status" in row)) return undefined;
  const status = object(row.status);
  if (!("qualityGateStatus" in status)) return undefined;
  return decode(gateStatus, status.qualityGateStatus);
}

function pendingAnalysis(row: Record<string, unknown>) {
  if (!isCloudPrId(row.pullRequestId))
    throw new Error("Invalid Sonar PR analysis identity");
  const revision = pendingRevision(row);
  const time = pendingTime(row);
  const status = pendingStatus(row);
  if (revision === undefined || time === undefined || status === undefined)
    return null;
  return { revision, time, status };
}

function prSnapshot(value: unknown, number: number) {
  const entries = rows(object(value).pullRequests);
  const keys = entries.map(({ key }) => decode(text, key));
  if (new Set(keys).size !== keys.length)
    throw new Error("Duplicate Sonar PR keys");
  const row = entries.find(({ key }) => key === String(number));
  if (!row) return null;
  const pending = pendingAnalysis(row);
  if (!pending) return null;
  const uuid = row.pullRequestId as string;
  const analysis = cloudPrAnalysis(row);
  if (
    !analysis ||
    analysis.revision !== pending.revision ||
    analysis.time !== pending.time
  )
    throw new Error("Invalid Sonar PR analysis identity");
  if (row.base !== row.target) throw new Error("Inconsistent Sonar PR target");
  const target = decode(one("master"), row.target);
  return {
    ...analysis,
    uuid,
    status: pending.status,
    url: decode(text, row.url),
    branch: decode(text, row.branch),
    target,
  };
}

export function issueTotal(value: unknown) {
  const data = object(value);
  const total = decode(count, data.total);
  if (
    object(data.paging).total !== total ||
    rows(data.issues).length !== Math.min(total, decode(positive, data.ps))
  )
    throw new Error("Inconsistent Sonar issue count");
  return total;
}

type Snapshot = NonNullable<ReturnType<typeof prSnapshot>>;
async function gateFacts(
  sonar: SonarService,
  snapshot: Snapshot,
  number: number,
) {
  try {
    const data = object((await sonar.gate(number)).projectStatus);
    const status = decode(gateStatus, data.status);
    const conditions = decode(list(conditionSchema), data.conditions);
    rows(data.periods);
    const ignored = decode(bool, data.ignoredConditions);
    return { status, conditions, ignored };
  } catch (error) {
    if (
      !(error instanceof SonarHttpError) ||
      ![404, 410].includes(error.status)
    )
      throw error;
    return { status: snapshot.status, conditions: [], ignored: true };
  }
}

async function prFacts(
  sonar: SonarService,
  snapshot: Snapshot,
  number: number,
): Promise<Sonar | null> {
  const gate = await gateFacts(sonar, snapshot, number);
  const newIssues = issueTotal(await sonar.prIssues(number));
  const current = prSnapshot(await sonar.prs(), number);
  if (
    current?.id !== snapshot.id ||
    current.status !== snapshot.status ||
    current.url !== snapshot.url ||
    current.branch !== snapshot.branch ||
    current.target !== snapshot.target
  )
    return null;
  const reasons = [];
  if (
    gate.status !== "OK" ||
    snapshot.status !== "OK" ||
    !gate.conditions.length ||
    gate.ignored
  )
    reasons.push("R01_GATE_NOT_PASSED");
  if (newIssues !== 0) reasons.push("R02_NEW_ISSUES");
  return decode(sonarSchema, {
    project: sonar.project,
    scope: "pr",
    pr_number: number,
    analysis_id: snapshot.id,
    pull_request_id: snapshot.uuid,
    analysed_sha: snapshot.revision,
    analysed_at: snapshot.time,
    pr_url: snapshot.url,
    branch: snapshot.branch,
    target_branch: snapshot.target,
    gate_status: gate.status,
    conditions: gate.conditions,
    new_issues: newIssues,
    reasons,
  });
}

function transient(error: unknown) {
  if (error instanceof SonarHttpError)
    return error.status === 429 || error.status >= 500;
  return (
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === "TimeoutError")
  );
}
async function pollPr(
  sonar: SonarService,
  number: number,
  head: string,
  opened: number,
  now: number,
  retryUnavailable: boolean,
) {
  try {
    const snapshot = prSnapshot(await sonar.prs(), number);
    if (
      snapshot?.revision === head &&
      Date.parse(snapshot.time) >= opened &&
      Date.parse(snapshot.time) <= now
    )
      return await prFacts(sonar, snapshot, number);
    return null;
  } catch (error) {
    if (!retryUnavailable || !transient(error)) throw error;
    return null;
  }
}

export async function checkPullRequest(
  sonar: SonarService,
  number: number,
  head: string,
  opened: number,
  clock: Clock,
  retryUnavailable = false,
): Promise<Sonar> {
  const deadline = opened + policy.analysisTimeoutMs;
  while (clock.now() < deadline) {
    const result = await pollPr(
      sonar,
      number,
      head,
      opened,
      clock.now(),
      retryUnavailable,
    );
    if (result && clock.now() < deadline) return result;
    const delay = Math.min(deadline - clock.now(), policy.analysisPollMs);
    if (delay > 0) await clock.sleep(delay);
  }
  throw new SonarTimeout();
}

function classifyIssue(row: Record<string, unknown>) {
  if (
    row.issueStatus === "FIXED" &&
    row.status === "CLOSED" &&
    row.resolution === "FIXED"
  )
    return "FIXED";
  if (row.issueStatus === "OPEN" && row.status === "OPEN") return "OPEN";
  if (row.issueStatus === "CONFIRMED" && row.status === "CONFIRMED")
    return "CONFIRMED";
  if (row.issueStatus === "FALSE_POSITIVE" || row.issueStatus === "ACCEPTED")
    return row.issueStatus;
  return null;
}
export function issueState(value: unknown, key: string, project: string) {
  if (issueTotal(value) !== 1) return null;
  const [row] = rows(object(value).issues);
  if (row?.key !== key || row.project !== project) return null;
  return classifyIssue(row);
}

export function mainSnapshot(value: unknown, commit?: string) {
  const entries = rows(object(value).analyses);
  const keys = entries.map(({ key }) => decode(text, key));
  if (new Set(keys).size !== keys.length)
    throw new Error("Duplicate Sonar analysis keys");
  const latest = entries[0];
  if (!latest) return null;
  const revision = decode(isCommitSha, latest.revision);
  const date = decode(timestamp, latest.date);
  if (commit !== undefined && revision !== commit) return null;
  if (entries.filter((entry) => entry.revision === revision).length !== 1)
    throw new Error("Ambiguous main analysis revision");
  return { key: keys[0]!, revision, date };
}

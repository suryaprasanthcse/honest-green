import { canonicalJson, isDigest, isObject } from "./canonical-json.js";
import type {
  P9Data,
  P10Data,
  P12Data,
  AnalysisData,
  RunEvent,
} from "./event-types.js";
import {
  isBranch,
  isCommitSha,
  isFork,
  type AnalysisRef,
  type VerificationEvidence,
} from "./evidence-types.js";

const tolerance = 120_000;
const serverTimestamp =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/u;
type Timeline = {
  pr?: RunEvent;
  prAnalysis?: RunEvent;
  merge?: RunEvent;
  mainAnalysis?: RunEvent;
  mergedVerdict?: RunEvent;
  needsPr?: boolean;
};
type Comparison = { logged: number; fetched: number };

function prNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function instant(value: unknown): number {
  if (typeof value !== "string" || !serverTimestamp.test(value))
    throw new Error("Missing server timestamp");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("Invalid server timestamp");
  return time;
}

function pair(
  logged: unknown,
  fetched: unknown,
  recorded: RunEvent,
): Comparison {
  const result = { logged: instant(logged), fetched: instant(fetched) };
  if (
    Math.abs(result.logged - result.fetched) > tolerance ||
    result.logged > instant(recorded.ts) + tolerance
  ) {
    throw new Error("Service timestamp did not match");
  }
  return result;
}

function slot(
  event: RunEvent,
): "pr" | "prAnalysis" | "merge" | "mainAnalysis" | undefined {
  if (event.event === "merge.done" || event.event === "merge.recovered")
    return "merge";
  if (event.event !== "step.done" && event.event !== "step.reused") return;
  if (event.step === "P9") return "pr";
  if (event.step === "P10") return "prAnalysis";
  if (event.step === "P13") return "mainAnalysis";
  return;
}

function payload(entry: RunEvent): string {
  const fields = Object.entries(entry.data).filter(
    ([key]) => key !== "process_start_ticks",
  );
  return canonicalJson(Object.fromEntries(fields));
}

function sameEvidence(a: RunEvent, b: RunEvent): boolean {
  return a.idem === b.idem && payload(a) === payload(b);
}

function gather(events: readonly RunEvent[]): Map<string, Timeline> {
  const tasks = new Map<string, Timeline>();
  for (const entry of events) {
    const field = slot(entry);
    if (!field && entry.event !== "task.verdict") continue;
    if (!entry.task_id) throw new Error("Service evidence has no task ID");
    const task = tasks.get(entry.task_id) ?? {};
    tasks.set(entry.task_id, task);
    if (!field) {
      if (entry.data.verdict === "MERGED") task.mergedVerdict = entry;
      if (entry.data.verdict === "WOULD_MERGE") task.needsPr = true;
      continue;
    }
    const prior = task[field];
    if (prior && !sameEvidence(prior, entry))
      throw new Error("Conflicting service evidence for task");
    task[field] ??= entry;
  }
  return tasks;
}

function matchesAnchor(
  body: string,
  anchor: P9Data["anchor"],
  events: readonly RunEvent[],
  entry: RunEvent,
): boolean {
  const target = events.find(({ seq }) => seq === anchor.seq);
  const text = `Log: ${entry.run_id} seq ${anchor.seq} ${anchor.hash}`;
  const markers = body
    .split(/\r?\n/u)
    .filter((line) => line.trim().startsWith("Log: "));
  return (
    target?.hash === anchor.hash &&
    target.run_id === entry.run_id &&
    events.indexOf(target) < events.indexOf(entry) &&
    markers.length === 1 &&
    markers[0]?.trim() === text
  );
}

function prDetails(entry: RunEvent): P9Data {
  const {
    pr_number: number,
    head_sha: head,
    created_at: created,
    anchor,
  } = entry.data;
  if (
    !prNumber(number) ||
    !isCommitSha(head) ||
    typeof created !== "string" ||
    !isObject(anchor) ||
    typeof anchor.seq !== "number" ||
    !Number.isSafeInteger(anchor.seq) ||
    !isDigest(anchor.hash)
  ) {
    throw new Error("Incomplete P9 evidence");
  }
  return {
    pr_number: number,
    head_sha: head,
    created_at: created,
    anchor: { seq: anchor.seq, hash: anchor.hash },
  };
}

function mergeDetails(entry: RunEvent, pr: P9Data): P12Data {
  const { pr_number: number, merge_sha: sha, merged_at: time } = entry.data;
  if (number !== pr.pr_number || !isCommitSha(sha) || typeof time !== "string")
    throw new Error("Incomplete merge evidence");
  return { pr_number: number, merge_sha: sha, merged_at: time };
}

function analysisDetails(entry: RunEvent): AnalysisData {
  const {
    project,
    scope,
    analysis_id: id,
    analysed_sha: sha,
    analysed_at: time,
  } = entry.data;
  if (
    typeof project !== "string" ||
    !project ||
    (scope !== "main" && scope !== "pr") ||
    typeof id !== "string" ||
    !id ||
    !isCommitSha(sha) ||
    typeof time !== "string"
  ) {
    throw new Error("Incomplete analysis evidence");
  }
  return {
    project,
    scope,
    analysis_id: id,
    analysed_sha: sha,
    analysed_at: time,
  };
}

async function checkAnalysis(
  entry: RunEvent,
  data: AnalysisData,
  locator: Pick<AnalysisRef, "prNumber" | "branch">,
  evidence: VerificationEvidence,
): Promise<Comparison> {
  const record = await evidence.analysis({
    project: data.project,
    scope: data.scope,
    id: data.analysis_id,
    ...locator,
  });
  if (
    !record ||
    record.id !== data.analysis_id ||
    record.revision !== data.analysed_sha
  )
    throw new Error("Analysis did not match");
  return pair(data.analysed_at, record.time, entry);
}

async function checkPrAnalysis(
  entry: RunEvent,
  pr: P9Data,
  evidence: VerificationEvidence,
): Promise<Comparison> {
  const analysis = analysisDetails(entry);
  const number = entry.data.pr_number as P10Data["pr_number"];
  if (
    analysis.scope !== "pr" ||
    number !== pr.pr_number ||
    analysis.analysed_sha !== pr.head_sha
  )
    throw new Error("PR analysis is for another revision");
  return checkAnalysis(entry, analysis, { prNumber: number }, evidence);
}

async function checkMainAnalysis(
  entry: RunEvent,
  merge: P12Data,
  branch: string,
  evidence: VerificationEvidence,
): Promise<Comparison | undefined> {
  if (entry.data.analysis === null && entry.data.confirm === "unconfirmed")
    return;
  const analysis = analysisDetails(entry);
  if (analysis.scope !== "main" || analysis.analysed_sha !== merge.merge_sha)
    throw new Error("Main analysis is for another revision");
  return checkAnalysis(entry, analysis, { branch }, evidence);
}

function ordered(pairs: readonly Comparison[]): boolean {
  return pairs.every((pair, index) => {
    const prev = pairs[index - 1];
    return (
      prev === undefined ||
      (pair.logged >= prev.logged && pair.fetched >= prev.fetched)
    );
  });
}

type Context = {
  events: readonly RunEvent[];
  evidence: VerificationEvidence;
  fork: string;
  branch: string;
};
async function taskTimeline(
  task: Timeline,
  context: Context,
): Promise<Comparison[]> {
  const { events, evidence, fork } = context;
  if (!task.pr) {
    if (
      task.prAnalysis ||
      task.merge ||
      task.mainAnalysis ||
      task.mergedVerdict ||
      task.needsPr
    )
      throw new Error("Missing PR evidence");
    return [];
  }
  const pr = prDetails(task.pr);
  const remote = await evidence.pullRequest({ fork, number: pr.pr_number });
  if (
    remote.headSha !== pr.head_sha ||
    !matchesAnchor(remote.body, pr.anchor, events, task.pr)
  )
    throw new Error("PR head or anchor did not match");
  const comparisons = [pair(pr.created_at, remote.createdAt, task.pr)];
  if (task.prAnalysis)
    comparisons.push(await checkPrAnalysis(task.prAnalysis, pr, evidence));
  if (task.merge) {
    await addMergeTimeline(task, task.merge, pr, remote, context, comparisons);
  } else if (
    task.mergedVerdict ||
    task.mainAnalysis ||
    remote.mergedAt !== null
  ) {
    throw new Error("Missing merge evidence");
  }
  if (!ordered(comparisons))
    throw new Error("External events are out of order");
  return comparisons;
}

async function addMergeTimeline(
  task: Timeline,
  entry: RunEvent,
  pr: P9Data,
  remote: Awaited<ReturnType<VerificationEvidence["pullRequest"]>>,
  context: Context,
  comparisons: Comparison[],
): Promise<void> {
  const merge = mergeDetails(entry, pr);
  if (
    !task.prAnalysis ||
    remote.mergeSha !== merge.merge_sha ||
    (task.mergedVerdict &&
      task.mergedVerdict.data.merge_sha !== merge.merge_sha)
  )
    throw new Error("Merge did not match");
  comparisons.push(pair(merge.merged_at, remote.mergedAt, entry));
  if (task.mainAnalysis) {
    const result = await checkMainAnalysis(
      task.mainAnalysis,
      merge,
      context.branch,
      context.evidence,
    );
    if (result) comparisons.push(result);
  } else if (task.mergedVerdict) throw new Error("Missing P13 outcome");
}

export async function verifyTimeline(
  events: readonly RunEvent[],
  evidence: VerificationEvidence,
): Promise<boolean> {
  const start = events.find(({ event }) => event === "run.start")?.data;
  if (!start || !isFork(start.fork) || !isBranch(start.branch)) return false;
  const comparisons: Comparison[] = [];
  for (const task of gather(events).values())
    comparisons.push(
      ...(await taskTimeline(task, {
        events,
        evidence,
        fork: start.fork,
        branch: start.branch,
      })),
    );
  return ordered(
    comparisons.sort((a, b) => a.logged - b.logged || a.fetched - b.fetched),
  );
}

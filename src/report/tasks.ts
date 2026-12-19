import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type AllowedRule, policy } from "../config/policy.js";
import { hasCode } from "../store/atomic-write.js";
import { compareCodeUnits } from "../store/canonical-json.js";
import type { RunEvent } from "../store/event-types.js";
import {
  list,
  number,
  object,
  readJson,
  text,
  texts,
  trustedPr,
} from "./evidence.js";

async function readSteps(dir: string | null) {
  async function read(name: string) {
    const envelope = object(dir && (await readJson(join(dir, `${name}.json`))));
    return {
      output: object(envelope.output),
      time: text(envelope.finished_at),
    };
  }
  return Promise.all([
    read("04-ir"),
    read("08-witness"),
    read("09-pr"),
    read("10-sonar"),
    read("12-merge"),
    read("13-confirm"),
    read("14-verdict"),
  ]);
}
async function taskDirectories(dir: string) {
  try {
    const entries = await readdir(join(dir, "tasks"), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}

type Outcome =
  | "merged"
  | "wouldMerge"
  | "refused"
  | "deferred"
  | "unaccounted"
  | "notStarted"
  | "unknown";

function outcome(
  verdict: unknown,
  merged: boolean,
  events: Map<string, RunEvent>,
  queued: boolean,
): Outcome {
  if (merged || verdict === "MERGED") return "merged";
  if (verdict === "WOULD_MERGE") return "wouldMerge";
  if (verdict === "REFUSED") return "refused";
  if (events.has("task.deferred")) return "deferred";
  if (events.has("task.start")) return "unaccounted";
  return queued ? "notStarted" : "unknown";
}

function taskIssue(
  ir: Record<string, unknown>,
  fallback: Record<string, unknown>,
) {
  const issue = object(ir.issue);
  const saved = object(ir.rule);
  const rule = text(issue.rule ?? fallback.rule);
  const current = policy.allowlist[rule as AllowedRule];
  return {
    key: text(issue.issue_key ?? fallback.issue_key),
    rule,
    name: text(saved.name ?? current?.name),
    line: number(issue.line ?? fallback.line),
    file: text(issue.file ?? fallback.file ?? object(ir.target).file),
    reportOnly:
      saved.merge === "no" ||
      (saved.merge !== "yes" && current?.merge === false),
  };
}

function witnessFacts(witness: Record<string, unknown>, time: string | null) {
  const python = object(object(witness.pythons)["3.13"]);
  const flaky = list(witness.flaky).map(object);
  return {
    time,
    before: number(object(python.base).passed),
    after: number(object(python.head).passed),
    flaky: flaky.map((item) => ({
      test: text(item.test_id),
      python: text(item.python),
    })),
  };
}

async function readTask(
  taskDir: string | null,
  id: string,
  queued: unknown,
  events: Map<string, RunEvent>,
  fork: string | null,
) {
  const [ir, witness, pr, sonar, merge, confirm, verdict] =
    await readSteps(taskDir);
  return projectTask({
    id,
    queued,
    events,
    fork,
    witnessAt: witness.time,
    verdictAt: verdict.time,
    steps: {
      ir: ir.output,
      witness: witness.output,
      pr: pr.output,
      sonar: sonar.output,
      merge: merge.output,
      confirm: confirm.output,
      verdict: verdict.output,
    },
  });
}

type TaskInput = {
  id: string;
  queued: unknown;
  events: Map<string, RunEvent>;
  fork: string | null;
  witnessAt: string | null;
  verdictAt: string | null;
  steps: Record<
    "ir" | "witness" | "pr" | "sonar" | "merge" | "confirm" | "verdict",
    Record<string, unknown>
  >;
};
function taskTiming(
  start: RunEvent | undefined,
  published: RunEvent | undefined,
  deferred: RunEvent | undefined,
  mergeEvent: RunEvent | undefined,
  verdictAt: string | null,
) {
  const terminal = published ?? deferred;
  return {
    time: terminal?.ts ?? verdictAt ?? (mergeEvent ?? start)?.ts ?? null,
    verdictSequence: published?.seq ?? null,
    start: (start ?? terminal)?.seq ?? Number.MAX_SAFE_INTEGER,
  };
}

function mergeFacts(
  { merge, confirm, verdict }: TaskInput["steps"],
  event: RunEvent | undefined,
  published: RunEvent | undefined,
) {
  return {
    mergedAt: text(merge.merged_at ?? event?.data.merged_at),
    commit: text(
      merge.merge_sha ??
        verdict.merge_sha ??
        event?.data.merge_sha ??
        published?.data.merge_sha,
    ),
    confirmation: text(confirm.confirm ?? verdict.confirm),
    confirmationReason: text(confirm.reason ?? verdict.confirmation_reason),
  };
}

function projectTask({
  id,
  queued,
  events,
  fork,
  witnessAt,
  verdictAt,
  steps,
}: TaskInput) {
  const { ir, witness, pr, sonar, merge, verdict } = steps;
  const published = events.get("task.verdict");
  const deferred = events.get("task.deferred");
  const start = events.get("task.start");
  const mergeEvent = events.get("merge.done") ?? events.get("merge.recovered");
  const settled = outcome(
    verdict.verdict ?? published?.data.verdict,
    merge.merged === true || Boolean(mergeEvent),
    events,
    Boolean(queued),
  );
  return {
    id,
    issue: taskIssue(ir, { ...start?.data, ...object(queued) }),
    model: {
      provider: text(object(ir.fixer).provider),
      name: text(object(ir.fixer).model),
    },
    outcome: settled,
    ...taskTiming(start, published, deferred, mergeEvent, verdictAt),
    ...mergeFacts(steps, mergeEvent, published),
    pr: trustedPr(pr.url ?? verdict.pr_url, fork),
    reasons: texts(verdict.reasons ?? published?.data.reasons),
    claim: text(events.get("fixer.exit")?.data.fixer_claim),
    sonar: {
      gate: text(sonar.gate_status),
      metrics: Array.isArray(sonar.conditions)
        ? texts(sonar.conditions.map((item) => object(item).metricKey))
        : null,
    },
    witness: witnessFacts(witness, witnessAt),
    published: Boolean(published),
  };
}

export type TaskFacts = Awaited<ReturnType<typeof readTask>>;

export async function taskFacts(
  dir: string,
  queue: unknown,
  events: RunEvent[],
  fork: string | null,
) {
  const queued = new Map<string, unknown>();
  const byTask = new Map<string, Map<string, RunEvent>>();
  for (const row of list(queue).map(object)) {
    const id = text(row.task_id);
    if (id) queued.set(id, row);
  }
  for (const entry of events) {
    if (entry.event === "queue.ready") {
      for (const id of texts(entry.data.task_ids))
        if (!queued.has(id)) queued.set(id, {});
    }
    if (!entry.task_id) continue;
    const previous = byTask.get(entry.task_id) ?? new Map<string, RunEvent>();
    if (entry.event !== "fixer.exit" || text(entry.data.fixer_claim))
      previous.set(entry.event, entry);
    byTask.set(entry.task_id, previous);
  }
  const dirs = new Set(await taskDirectories(dir));
  const ids = new Set([...queued.keys(), ...byTask.keys(), ...dirs]);
  const rows = await Promise.all(
    [...ids].map((id) =>
      readTask(
        dirs.has(id) ? join(dir, "tasks", id) : null,
        id,
        queued.get(id),
        byTask.get(id) ?? new Map(),
        fork,
      ),
    ),
  );
  return rows.sort((a, b) => a.start - b.start || compareCodeUnits(a.id, b.id));
}

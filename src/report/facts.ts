import { join } from "node:path";
import { readEvents } from "../store/events.js";
import { verifyRun } from "../store/verify.js";
import type { VerificationEvidence } from "../store/evidence-types.js";
import { number, object, readJson, text } from "./evidence.js";
import { taskFacts, type TaskFacts } from "./tasks.js";
import {
  budgetTimes,
  eventProblems,
  hoursWithoutClock,
  reportWindow,
} from "./timeline.js";

function startUsage(value: unknown) {
  const left = number(value);
  return left === null
    ? null
    : { percent: (10_000 - left) / 100, source: "typed" };
}
function endUsage(value: unknown) {
  const item = object(value);
  const used = number(item.used_basis_points);
  const source = text(item.source);
  return used === null ? null : { percent: used / 100, source };
}

function models(tasks: TaskFacts[]) {
  const found = new Map<string, TaskFacts["model"]>();
  for (const { model } of tasks) {
    if (model.name || model.provider) found.set(JSON.stringify(model), model);
  }
  return [...found.values()];
}

function weakSpots(tasks: TaskFacts[]) {
  const changes = tasks.filter(({ outcome }) =>
    ["merged", "refused", "wouldMerge"].includes(outcome),
  );
  const measured = changes.flatMap(({ sonar }) =>
    sonar.metrics === null ? [] : [sonar.metrics],
  );
  return {
    changes: changes.length,
    measured: measured.length,
    missingConditions: measured.filter(
      (metrics) =>
        !metrics.includes("new_coverage") ||
        !metrics.includes("new_duplicated_lines_density"),
    ).length,
  };
}

function counts(tasks: TaskFacts[], hasQueue: boolean) {
  const result = {
    merged: 0,
    wouldMerge: 0,
    refused: 0,
    deferred: 0,
    unaccounted: 0,
    notStarted: 0,
    unknown: 0,
  };
  for (const { outcome } of tasks) result[outcome] += 1;
  return { ...result, notStarted: hasQueue ? result.notStarted : null };
}

export interface ReportVerificationOptions {
  offline?: boolean;
  evidence?: VerificationEvidence;
  cwd?: string;
}

async function reportVerification(
  runDir: string,
  runId: string,
  plan: Record<string, unknown>,
  options: ReportVerificationOptions,
) {
  const plannedHours = number(plan.durationMs);
  const minHours =
    plannedHours === null ? 6 : Math.min(6, (plannedHours * 0.99) / 3_600_000);
  const offline = options.offline ?? true;
  const checked = await verifyRun({
    runDir,
    runId,
    minHours,
    offline,
    ...(options.evidence ? { evidence: options.evidence } : {}),
    ...(!offline ? { unreachableAsSkipped: true } : {}),
  });
  const remoteUnavailable = checked.some(
    ({ id, status, detail }) =>
      (id === "V8" || id === "V9") &&
      status === "SKIPPED" &&
      detail === "service unreachable",
  );
  const results = remoteUnavailable
    ? checked.map((check) =>
        check.id === "V8" || check.id === "V9"
          ? {
              ...check,
              status: "SKIPPED" as const,
              detail: "service unreachable",
            }
          : check,
      )
    : checked;
  return {
    results,
    command: {
      offline,
      minHours,
      plannedHours: plannedHours === null ? null : plannedHours / 3_600_000,
    },
  };
}

export async function collectFacts(
  runDir: string,
  runId: string,
  options: ReportVerificationOptions = {},
) {
  const [snapshot, plan, queue, quota] = await Promise.all([
    readEvents(join(runDir, "events.jsonl")),
    readJson(join(runDir, "night-plan.json")).then(object),
    readJson(join(runDir, "03-queue.json")),
    readJson(join(runDir, "quota.json")).then(object),
  ]);
  const { events } = snapshot;
  const launch = events.find(({ event }) => event === "run.start");
  const finished = events.some(
    ({ event, run_id }) => event === "run.end" && run_id === runId,
  );
  const brokenLog = Boolean(
    snapshot.problem ||
    snapshot.tail.length ||
    events.some(
      (entry, index) => entry.run_id !== runId || entry.seq !== index,
    ),
  );
  const fork = text(launch?.data.fork ?? object(plan.config).fork);
  const [tasks, verificationResult] = await Promise.all([
    taskFacts(runDir, queue, events, fork),
    reportVerification(runDir, runId, plan, options),
  ]);
  const { results: verification, command: verificationCommand } =
    verificationResult;
  const { members, ...unattended } = reportWindow(events);
  const windows = object(quota.windows);
  return {
    runId,
    date: unattended.start ?? events[0]?.ts ?? null,
    fork,
    mode: text(launch?.data.mode ?? plan.mode),
    finished,
    brokenLog,
    unattended,
    counts: counts(
      tasks,
      Array.isArray(queue) ||
        events.some(({ event }) => event === "queue.ready"),
    ),
    tasks,
    mergingStoppedAt:
      events.find(({ event }) => event === "merging.stopped")?.seq ?? null,
    problems: eventProblems(events),
    weakSpots: {
      ...weakSpots(tasks),
      withoutTimestampHours: hoursWithoutClock(
        unattended.start,
        unattended.durationMs,
        members,
      ),
    },
    budget: {
      models: models(tasks),
      fiveHour: {
        start: startUsage(plan.fiveHour),
        end: endUsage(windows["5h"]),
      },
      week: { start: startUsage(plan.weekly), end: endUsage(windows.week) },
      ...budgetTimes(members, unattended.start !== null),
    },
    verification,
    verificationCommand,
  };
}

export type ReportFacts = Awaited<ReturnType<typeof collectFacts>>;

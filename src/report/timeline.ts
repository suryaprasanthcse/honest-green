import type { EventName, RunEvent } from "../store/event-types.js";
import { hour } from "../store/verify-local.js";
import { number, text, texts } from "./evidence.js";

export function reportWindow(events: RunEvent[]) {
  const start = events
    .filter((entry) => entry.event === "unattended.begin")
    .at(-1);
  const begin = start ? events.indexOf(start) : -1;
  const end = events
    .slice(begin + 1)
    .find(
      (entry) =>
        entry.event === "unattended.end" &&
        entry.data.window_id === start?.data.window_id,
    );
  const observed = end ?? events.at(-1);
  const durationMs =
    start && observed
      ? Math.max(0, Date.parse(observed.ts) - Date.parse(start.ts))
      : null;
  return {
    start: start?.ts ?? null,
    end: end?.ts ?? null,
    durationMs,
    stopReason: text(end?.data.reason),
    members: events.slice(begin + 1, end ? events.indexOf(end) + 1 : undefined),
  };
}

export function hoursWithoutClock(
  start: string | null,
  span: number | null,
  events: RunEvent[],
) {
  if (start === null || span === null) return null;
  const first = Date.parse(start);
  const buckets = new Set<number>();
  for (const entry of events) {
    if (
      entry.event !== "time.check" ||
      !Number.isFinite(Date.parse(String(entry.data.github_date)))
    )
      continue;
    const age = Date.parse(entry.ts) - first;
    if (age >= 0 && age < span) buckets.add(Math.floor(age / hour));
  }
  return Math.ceil(span / hour) - buckets.size;
}

type Ends = (entry: RunEvent) => boolean;
function elapsed(events: RunEvent[], opens: EventName, closes: Ends) {
  let start: number | null = null;
  let total = 0;
  for (const entry of events) {
    const at = Date.parse(entry.ts);
    if (entry.event === opens) start ??= at;
    else if (start !== null && closes(entry)) {
      total += Math.max(0, at - start);
      start = null;
    }
  }
  const observed = events.at(-1);
  if (start !== null && observed)
    total += Math.max(0, Date.parse(observed.ts) - start);
  return total;
}

function idleEnds(events: RunEvent[]): Set<RunEvent> {
  const end = new Set<RunEvent>();
  let resume: RunEvent | undefined;
  for (const entry of events) {
    // A restart that simply returns to pacing is not work. If task work follows
    // a restart without a new start, charge idle only up to the restart itself.
    if (entry.event === "run.resumed") resume = entry;
    if (entry.event === "idle" || entry.event === "task.start")
      resume = undefined;
    if (entry.event === "task.start" || entry.event === "unattended.end")
      end.add(entry);
    if (
      resume &&
      entry.task_id &&
      (entry.event === "step.start" ||
        entry.event === "step.reused" ||
        entry.event === "merge.recovered")
    ) {
      end.add(resume);
      resume = undefined;
    }
  }
  return end;
}

export function budgetTimes(events: RunEvent[], measured: boolean) {
  const idleEnd = idleEnds(events);
  const closes =
    (names: EventName[]): Ends =>
    (entry) =>
      names.includes(entry.event);
  return {
    idleMs: measured
      ? elapsed(events, "idle", (entry) => idleEnd.has(entry))
      : null,
    allowanceWaitMs: measured
      ? elapsed(
          events,
          "quota.wait",
          closes([
            "quota.resume",
            "task.deferred",
            "task.verdict",
            "unattended.end",
          ]),
        )
      : null,
    mergeHoldMs: measured
      ? elapsed(
          events,
          "merge.hold",
          closes([
            "merge.hold_ended",
            "merging.stopped",
            "task.verdict",
            "unattended.end",
          ]),
        )
      : null,
  };
}

const problemLabels = {
  error: "error",
  "quota.wait": "allowance wait",
  "rule.paused": "rule paused",
  "file.paused": "file paused",
  "provider.switched": "provider switched",
  "provider.auth_failed": "provider sign-in failed",
  "merging.stopped": "merging stopped",
  "merge.hold": "merge hold",
  "task.deferred": "task deferred",
} as const;
export type Problem = { time: string; task: string | null } & (
  | { kind: "crash"; gap: number | null; orphanStopped: boolean }
  | {
      kind: "event";
      label: string;
      reason: string | null;
      detail: string | null;
    }
);

function describeEvent(event: RunEvent, task: string | null): Problem | null {
  const { data, ts: time } = event;
  if (event.event === "fixer.exit" && data.classification === "timeout")
    return {
      kind: "event",
      time,
      task,
      label: "Fixer timeout",
      reason: null,
      detail: null,
    };
  const label = problemLabels[event.event as keyof typeof problemLabels];
  if (!label) return null;
  return {
    kind: "event",
    time,
    task,
    label,
    reason:
      text(data.reason ?? data.code ?? data.classification) ??
      text(texts(data.reasons).join(", ")),
    detail: text(data.error ?? data.message ?? data.rule ?? data.file),
  };
}

export function eventProblems(events: RunEvent[]): Problem[] {
  const problems: Problem[] = [];
  let crash: Extract<Problem, { kind: "crash" }> | undefined;
  for (const entry of events) {
    const { event, ts: time, task_id, data } = entry;
    const task = task_id ?? null;
    if (event === "run.resumed" && data.restart_source !== "manual") {
      crash = {
        kind: "crash",
        time,
        task,
        gap: number(data.gap_seconds),
        orphanStopped: false,
      };
      problems.push(crash);
      continue;
    }
    if (event === "error" && data.orphan_status === "stopped" && crash) {
      crash.orphanStopped = true;
      continue;
    }
    if (event === "error" && data.orphan_status === "gone") continue;
    const problem = describeEvent(entry, task);
    if (problem) problems.push(problem);
  }
  return problems;
}

import { isDigest } from "./canonical-json.js";
import { parseIst } from "./event-codec.js";
import type { RunEvent } from "./event-types.js";
import { taskIdPattern } from "./keys.js";

export const minute = 60_000;
export const hour = 60 * minute;
type Window = {
  start: RunEvent;
  end: RunEvent;
  members: readonly RunEvent[];
  launch?: RunEvent;
};

export function validSequence(events: readonly RunEvent[]): boolean {
  if (!events.length) return false;
  let highWater = -Infinity;
  return events.every((event, index) => {
    const ts = parseIst(event.ts);
    if (event.seq !== index || !Number.isFinite(ts) || ts < highWater - 2000)
      return false;
    highWater = Math.max(highWater, ts);
    return true;
  });
}

export function selectWindow(
  events: readonly RunEvent[],
  runId: string,
): Window | undefined {
  const latest = events
    .filter(({ event }) => event === "unattended.begin")
    .at(-1);
  const beginIndex = latest === undefined ? -1 : events.indexOf(latest);
  const start = events[beginIndex];
  if (
    !start ||
    typeof start.data.window_id !== "string" ||
    !start.data.window_id
  )
    return;
  const boundaries = events
    .slice(beginIndex + 1)
    .filter(({ event }) => event === "unattended.end");
  const [end] = boundaries;
  if (boundaries.length !== 1 || end?.data.window_id !== start.data.window_id)
    return;
  const endIndex = events.indexOf(end);
  const members = events.slice(beginIndex, endIndex + 1);
  if (members.some(({ run_id }) => run_id !== runId)) return;
  const launch = events
    .slice(0, beginIndex)
    .filter(({ event }) => event === "run.start" || event === "run.resumed")
    .at(-1);
  return { start, end, members, ...(launch ? { launch } : {}) };
}

export function meetsDuration(
  window: Window | undefined,
  minHours: number,
): boolean {
  if (!window) return false;
  const span = parseIst(window.end.ts) - parseIst(window.start.ts);
  return span >= minHours * hour && span >= 0;
}

function incarnation(event: RunEvent): string {
  return `${event.boot}:${event.pid}:${event.data.process_start_ticks}`;
}

export function withinGaps(
  events: readonly RunEvent[],
  maxMinutes: number,
): boolean {
  if (!events.length) return false;
  return events.every((event, index) => {
    const ts = parseIst(event.ts);
    if (!Number.isFinite(ts)) return false;
    const prior = events[index - 1];
    if (!prior) return true;
    const wall = ts - parseIst(prior.ts);
    if (wall > maxMinutes * minute) return false;
    if (incarnation(prior) !== incarnation(event)) return true;
    const mono = event.mono_ms - prior.mono_ms;
    return mono >= 0 && mono <= maxMinutes * minute;
  });
}

function supervised(event: RunEvent): boolean {
  return (
    event.event === "run.resumed" &&
    event.data.stdin_closed === true &&
    event.data.restart_source === "supervise.sh"
  );
}

export function unattended(window: Window | undefined): boolean {
  if (
    !window?.launch ||
    window.start.data.stdin_closed !== true ||
    window.launch.data.stdin_closed !== true
  )
    return false;
  let processId = incarnation(window.launch);
  return window.members.every((entry) => {
    const next = incarnation(entry);
    const restart =
      entry.event === "run.resumed" || entry.event === "run.start";
    if ((next !== processId || restart) && !supervised(entry)) return false;
    processId = next;
    return true;
  });
}

export function uniqueCompletions(events: readonly RunEvent[]): boolean {
  const keys = new Set<string>();
  for (const entry of events) {
    if (entry.event !== "step.done") continue;
    if (!isDigest(entry.idem) || keys.has(entry.idem)) return false;
    keys.add(entry.idem);
  }
  return true;
}

function validBatch(
  data: RunEvent["data"],
): data is RunEvent["data"] & { task_ids: string[] } {
  const {
    task_ids: ids,
    first_five: first,
    merge_count: merge,
    report_count: report,
  } = data;
  return (
    Array.isArray(ids) &&
    Array.isArray(first) &&
    ids.every((id) => typeof id === "string" && taskIdPattern.test(id)) &&
    typeof merge === "number" &&
    Number.isSafeInteger(merge) &&
    merge >= 0 &&
    typeof report === "number" &&
    Number.isSafeInteger(report) &&
    report >= 0 &&
    ids.length === merge + report &&
    first.length === Math.min(ids.length, 5) &&
    first.every((id, index) => id === ids[index])
  );
}

export function queueAccounted(events: readonly RunEvent[]): boolean {
  const tasks = new Map<string, "queued" | "started" | "finished">();
  let batch = false;
  for (const { event, data, task_id: id } of events) {
    if (event === "queue.ready") {
      if (!validBatch(data) || !addBatch(tasks, data.task_ids)) return false;
      batch = true;
    } else if (
      event === "task.start" ||
      event === "task.verdict" ||
      event === "task.deferred"
    ) {
      if (!id || !advanceTask(tasks, id, event)) return false;
    }
  }
  return batch && ![...tasks.values()].includes("started");
}

type QueueState = Map<string, "queued" | "started" | "finished">;
function addBatch(queue: QueueState, ids: string[]): boolean {
  for (const id of ids) {
    if (queue.has(id)) return false;
    queue.set(id, "queued");
  }
  return true;
}

function advanceTask(
  queue: QueueState,
  id: string,
  event: "task.start" | "task.verdict" | "task.deferred",
): boolean {
  const state = queue.get(id);
  if (state === undefined || state === "finished") return false;
  if (event === "task.start" && state !== "queued") return false;
  queue.set(id, event === "task.start" ? "started" : "finished");
  return true;
}

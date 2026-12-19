import { join } from "node:path";
import {
  advancePauses,
  emptyPauseState,
  savePauseState,
} from "../picker/pauses.js";
import type { PauseState, QueueTask, TaskOutcome } from "../picker/types.js";
import type { JsonObject } from "../store/canonical-json.js";
import type { RunEvent } from "../store/event-types.js";
import { readEvents } from "../store/events.js";
import type { RunStore } from "../store/run-store.js";

export async function history(dir: string) {
  const snapshot = await readEvents(join(dir, "events.jsonl"));
  if (snapshot.problem) throw new Error("Corrupt night event history");
  return snapshot.events;
}
export const terminal = (entry: RunEvent) =>
  entry.event === "task.verdict" || entry.event === "task.deferred";
export function cursor(events: RunEvent[]) {
  const starts = events.filter(({ event }) => event === "task.start");
  const outcomes = events.filter(terminal);
  const done = new Set(outcomes.map(({ task_id }) => task_id));
  const active = starts.find((entry) => !done.has(entry.task_id));
  let failures = 0;
  for (const entry of outcomes)
    failures = entry.data.unexpected === true ? failures + 1 : 0;
  return { starts, outcomes, done, active, failures };
}

function result(data: RunEvent["data"]): TaskOutcome["status"] {
  if (data.verdict === "MERGED") return "allowed";
  if (data.verdict === "WOULD_MERGE") return "would_merge";
  if (data.verdict === "REFUSED") return "refused";
  return "deferred";
}
function probe(state: PauseState, task: QueueTask, at: number) {
  for (const pause of state.paused_files) {
    if (pause.file === task.file && pause.rule === task.rule)
      pause.last_probe_ms = at;
  }
}
export async function restorePauses(
  store: RunStore,
  events: RunEvent[],
  queue: QueueTask[],
) {
  let state = emptyPauseState();
  const tasks = new Map(queue.map((row) => [row.task_id, row]));
  for (const entry of events) {
    const task = entry.task_id && tasks.get(entry.task_id);
    if (!task) continue;
    if (entry.event === "task.start" && entry.data.probe === true)
      probe(state, task, Date.parse(entry.ts));
    if (terminal(entry)) state = await apply(store, events, state, task, entry);
  }
  await savePauseState(store, state);
  return state;
}
async function apply(
  store: RunStore,
  events: RunEvent[],
  state: PauseState,
  task: QueueTask,
  entry: RunEvent,
) {
  const codes = Array.isArray(entry.data.reasons)
    ? entry.data.reasons.filter(
        (code): code is string => typeof code === "string",
      )
    : [];
  const next = advancePauses(state, {
    ...task,
    status: result(entry.data),
    codes,
    at_ms: Date.parse(entry.ts),
  });
  for (const notice of next.events) {
    if (
      events.some(
        (prior) =>
          prior.task_id === task.task_id &&
          prior.event === notice.event &&
          prior.data.code === notice.data.code,
      )
    )
      continue;
    await store.append({
      actor: "picker",
      task_id: task.task_id,
      event: notice.event,
      data: notice.data as JsonObject,
    });
  }
  return next.state;
}
export const idleReason = (entry?: RunEvent) =>
  typeof entry?.data.reason === "string" ? entry.data.reason : null;
export function currentWork(events: RunEvent[]) {
  const active = cursor(events).active;
  if (!active?.task_id) return null;
  const changes = events.filter(
    (entry) => entry.task_id === active.task_id && entry.seq >= active.seq,
  );
  const step = changes
    .filter(({ event }) => event === "step.start" || event === "step.reused")
    .at(-1);
  const latestWait = changes
    .filter(({ event }) =>
      ["quota.wait", "quota.resume", "merge.hold", "merge.hold_ended"].includes(
        event,
      ),
    )
    .at(-1);
  const waiting =
    latestWait && ["quota.wait", "merge.hold"].includes(latestWait.event)
      ? latestWait
      : null;
  return {
    task: active.task_id,
    step: step?.step ?? "P4",
    since: waiting?.ts ?? step?.ts ?? active.ts,
    waiting: waiting?.event ?? null,
  } as const;
}

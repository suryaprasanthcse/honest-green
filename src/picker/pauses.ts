import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "../store/atomic-write.js";
import { isObject } from "../store/canonical-json.js";
import type { RunStore } from "../store/run-store.js";
import { policy } from "../config/policy.js";
import type { FilePause, PauseState, QueueTask, TaskOutcome } from "./types.js";

export function emptyPauseState(): PauseState {
  return {
    rule_counters: {},
    rule_task_ids: {},
    file_counters: {},
    file_task_ids: {},
    paused_rules: [],
    paused_files: [],
  };
}
export interface PauseTransition {
  state: PauseState;
  events: Array<{
    event: "rule.paused" | "file.paused" | "file.unpaused";
    data: Record<string, unknown>;
  }>;
}
export function advancePauses(
  current: PauseState,
  outcome: TaskOutcome,
): PauseTransition {
  const state: PauseState = structuredClone(current);
  const events: PauseTransition["events"] = [];
  if (outcome.status === "error" || outcome.status === "deferred")
    return { state, events };
  const refusalCodes = [
    ...new Set(outcome.codes?.filter((code) => code.startsWith("R"))),
  ];
  if (outcome.status === "refused" && refusalCodes.length === 0)
    return { state, events };
  if (outcome.rule !== "python:S1192") advanceRule(state, outcome, events);
  else if (outcome.status === "refused")
    refuseFile(state, outcome, refusalCodes, events);
  else allowFile(state, outcome.file, events);
  return { state, events };
}

function advanceRule(
  state: PauseState,
  outcome: TaskOutcome,
  events: PauseTransition["events"],
): void {
  const count =
    outcome.status === "refused"
      ? (state.rule_counters[outcome.rule] ?? 0) + 1
      : 0;
  state.rule_counters[outcome.rule] = count;
  state.rule_task_ids ??= {};
  state.rule_task_ids[outcome.rule] =
    outcome.status === "refused"
      ? [...(state.rule_task_ids[outcome.rule] ?? []), outcome.task_id].slice(
          -3,
        )
      : [];
  if (
    count >= 3 &&
    !state.paused_rules.some((pause) => pause.rule === outcome.rule)
  ) {
    const task_ids = state.rule_task_ids[outcome.rule]!;
    const pause = {
      rule: outcome.rule,
      file: "" as const,
      code: "rule_refusals" as const,
      task_ids,
      paused: true as const,
    };
    state.paused_rules.push(pause);
    events.push({ event: "rule.paused", data: pause });
  }
}

function allowFile(
  state: PauseState,
  file: string,
  events: PauseTransition["events"],
): void {
  const counters = state.file_counters[file] ?? {};
  state.file_task_ids ??= {};
  const taskIds = state.file_task_ids[file] ?? {};
  state.file_counters[file] = Object.fromEntries(
    Object.keys(counters).map((code) => [code, 0]),
  );
  state.file_task_ids[file] = Object.fromEntries(
    Object.keys(taskIds).map((code) => [code, []]),
  );
  const removed = state.paused_files.filter((pause) => pause.file === file);
  if (removed.length === 0) return;
  state.paused_files = state.paused_files.filter(
    (pause) => pause.file !== file,
  );
  events.push({
    event: "file.unpaused",
    data: {
      rule: "python:S1192",
      file,
      task_ids: [...new Set(removed.flatMap((pause) => pause.task_ids))],
    },
  });
}

function refuseFile(
  state: PauseState,
  outcome: TaskOutcome,
  codes: string[],
  events: PauseTransition["events"],
): void {
  const counters = state.file_counters[outcome.file] ?? {};
  state.file_task_ids ??= {};
  const taskIds = state.file_task_ids[outcome.file] ?? {};
  const reset: Record<string, number> = Object.fromEntries(
    Object.keys(counters).map((code) => [code, 0]),
  );
  const nextTaskIds: Record<string, string[]> = Object.fromEntries(
    Object.keys(taskIds).map((code) => [code, []]),
  );
  for (const code of codes) {
    reset[code] = (counters[code] ?? 0) + 1;
    nextTaskIds[code] = [...(taskIds[code] ?? []), outcome.task_id].slice(-3);
  }
  state.file_counters[outcome.file] = reset;
  state.file_task_ids[outcome.file] = nextTaskIds;
  for (const code of codes)
    if (
      reset[code]! >= 3 &&
      !state.paused_files.some(
        (pause) => pause.file === outcome.file && pause.code === code,
      )
    ) {
      const pause: FilePause = {
        rule: "python:S1192",
        file: outcome.file,
        code,
        task_ids: nextTaskIds[code]!,
        paused: true,
        paused_at_ms: outcome.at_ms,
      };
      state.paused_files.push(pause);
      events.push({ event: "file.paused", data: pause });
    }
}
export type QueueSelection = {
  task: QueueTask | null;
  state: PauseState;
  probe: boolean;
};
export function selectNextTask(
  queue: readonly QueueTask[],
  current: PauseState,
  nowMs: number,
): QueueSelection {
  for (const task of queue) {
    if (current.paused_rules.some((pause) => pause.rule === task.rule))
      continue;
    if (
      task.rule === "python:S1192" &&
      current.paused_files.some((pause) => pause.file === task.file)
    )
      continue;
    return { task, state: structuredClone(current), probe: false };
  }
  const state = structuredClone(current);
  for (const pause of state.paused_files) {
    if (
      nowMs - (pause.last_probe_ms ?? pause.paused_at_ms) >=
      policy.probeIntervalMs
    ) {
      for (const sameFile of state.paused_files)
        if (sameFile.file === pause.file) sameFile.last_probe_ms = nowMs;
      const task = queue.find(
        (candidate) =>
          candidate.rule === pause.rule && candidate.file === pause.file,
      );
      if (task) return { task, state, probe: true };
    }
  }
  return { task: null, state, probe: false };
}

export async function loadPauseState(runDir: string): Promise<PauseState> {
  let text: string;
  try {
    text = await readFile(join(runDir, "pauses.json"), "utf8");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return emptyPauseState();
  }
  const value: unknown = JSON.parse(text);
  if (
    !isObject(value) ||
    !isObject(value.rule_counters) ||
    !isObject(value.file_counters) ||
    !Array.isArray(value.paused_rules) ||
    !Array.isArray(value.paused_files)
  )
    throw new Error("Invalid pauses.json state");
  return value as PauseState;
}
export async function savePauseState(
  store: RunStore,
  state: PauseState,
): Promise<void> {
  await store.writeArtifact("pauses.json", state);
}

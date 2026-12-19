import type { JsonObject } from "./canonical-json.js";
import type { StepId } from "./keys.js";

export const actors = [
  "system",
  "picker",
  "fixer",
  "witness",
  "gatekeeper",
  "merge",
  "clerk",
] as const;
export type Actor = (typeof actors)[number];
export const genericEvents = [
  "heartbeat",
  "time.check",
  "task.start",
  "step.start",
  "step.reused",
  "fixer.exit",
  "quota.wait",
  "quota.resume",
  "gate.decision",
  "task.deferred",
  "rule.paused",
  "merging.stopped",
  "merge.hold",
  "merge.hold_ended",
  "file.paused",
  "file.unpaused",
  "provider.switched",
  "provider.auth_failed",
  "idle",
  "error",
  "report.written",
] as const;
export const structuredEvents = [
  "run.start",
  "run.resumed",
  "unattended.begin",
  "unattended.end",
  "queue.ready",
  "step.done",
  "merge.done",
  "merge.recovered",
  "task.verdict",
  "run.end",
] as const;
export const eventNames = [...genericEvents, ...structuredEvents] as const;
export type EventName = (typeof eventNames)[number];
export type RestartSource = "supervise.sh" | "manual";
export type LaunchEvidence = {
  stdin_closed: boolean;
  restart_source?: RestartSource;
};
export type MainStart = {
  fork: string;
  branch: string;
  main_start_sha: string;
};
export type RunStartData = LaunchEvidence &
  Partial<MainStart> & { mode?: "watch" | "merge"; planned_ms?: number };
export type RunResumedData = LaunchEvidence & { gap_seconds: number };
export type RunEndData = { main_end_sha: string };
export type TimeCheckData = { local_time: string; github_date: string };
export type HeartbeatData = {
  task_id: string | null;
  step: StepId | null;
  since: string;
  waiting_for: string | null;
  free_memory_bytes: number;
  free_disk_bytes: number;
  available_cpus: number;
  allowance: JsonObject;
};
export type TaskStartData = {
  rule: string;
  file: string;
  line: number | null;
  probe: boolean;
};
export type TaskDeferredData = {
  reason: string;
  reasons: string[];
  unexpected?: boolean;
  error?: string;
};
export type IdleData = { reason: string; until_ms: number };
export type UnattendedWindowData = { window_id: string };
export type UnattendedBeginData = UnattendedWindowData & {
  stdin_closed: boolean;
};
export type ProcessEventData = { process_start_ticks: string };
export type QueueReadyData = {
  task_ids: string[];
  first_five: string[];
  merge_count: number;
  report_count: number;
};
export type LogAnchor = { seq: number; hash: string };
export type P9Data = {
  pr_number: number;
  head_sha: string;
  created_at: string;
  anchor: LogAnchor;
};
export type AnalysisData = {
  project: string;
  scope: "pr" | "main";
  analysis_id: string;
  analysed_sha: string;
  analysed_at: string;
};
export type P10Data = AnalysisData & { scope: "pr"; pr_number: number };
export type P12Data = {
  pr_number: number;
  merge_sha: string;
  merged_at: string;
};
export type P13Data =
  | (AnalysisData & { scope: "main" })
  | { analysis: null; confirm: "unconfirmed" };
export type TaskVerdictData =
  | { verdict: "MERGED"; merge_sha: string; merge_idem: string }
  | { verdict: "REFUSED" | "WOULD_MERGE" };

type EventFields = {
  actor: Actor;
  task_id?: string;
  step?: StepId;
  idem?: string;
};
export type RawEventInput = EventFields & {
  event: EventName;
  data?: JsonObject;
};
type Structured<N extends EventName, D> = EventFields & {
  event: N;
  data: D & JsonObject;
};
type CompletedStep =
  | { step: "P9"; data: P9Data & JsonObject }
  | { step: "P10"; data: P10Data & JsonObject }
  | { step: "P13"; data: P13Data & JsonObject }
  | { step: Exclude<StepId, "P9" | "P10" | "P13">; data?: JsonObject };

export type EventInput =
  | (RawEventInput & { event: (typeof genericEvents)[number] })
  | Structured<"run.start", RunStartData>
  | Structured<"run.resumed", RunResumedData>
  | Structured<"run.end", RunEndData>
  | Structured<"unattended.begin", UnattendedBeginData>
  | Structured<"unattended.end", UnattendedWindowData>
  | Structured<"queue.ready", QueueReadyData>
  | Structured<"merge.done" | "merge.recovered", P12Data>
  | Structured<"task.verdict", TaskVerdictData>
  | (EventFields & { event: "step.done"; idem: string } & CompletedStep);

export type RunEvent = Omit<RawEventInput, "data"> & {
  v: 1;
  seq: number;
  ts: string;
  mono_ms: number;
  boot: string;
  pid: number;
  run_id: string;
  data: JsonObject & ProcessEventData;
  prev: string;
  hash: string;
};

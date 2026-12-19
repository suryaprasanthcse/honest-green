import type { RunEvent } from "./event-types.js";

function field(event: RunEvent, key: string): string {
  const value = event.data[key];
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (typeof value === "string")
    return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  return "?";
}

const summaries: Partial<
  Record<RunEvent["event"], (event: RunEvent) => string>
> = {
  "unattended.begin": () => "unattended run started",
  "unattended.end": (event) =>
    `unattended run ended: ${field(event, "reason")}`,
  "run.start": (event) =>
    `run started, mode=${field(event, "mode")}, planned ${field(event, "planned_ms")} ms`,
  "run.end": (event) =>
    `run ended on ${field(event, "main_end_sha").slice(0, 7)}`,
  "time.check": (event) =>
    `checked local clock against GitHub ${field(event, "github_date")}`,
  heartbeat: (event) =>
    `heartbeat ${event.step ?? "idle"}, since ${field(event, "since")}, waiting for ${field(event, "waiting_for")}`,
  "task.start": (event) =>
    `started ${field(event, "rule")} ${field(event, "file")}:${field(event, "line")}${event.data.probe === true ? " (probe)" : ""}`,
  "task.deferred": (event) => `deferred: ${field(event, "reason")}`,
  idle: (event) => `idle: ${field(event, "reason")}`,
  error: (event) =>
    event.data.reason === "final_main_read_retry"
      ? `final GitHub main read failed; retrying in ${field(event, "retry_in_ms")} ms`
      : "error",
  "gate.decision": (event) => `gate: ${field(event, "decision")}`,
  "merge.hold": () => "holding merges, polling for main analysis",
  "merge.hold_ended": () => "main confirmed; merges may continue",
  "merging.stopped": (event) => `merging stopped: ${field(event, "reason")}`,
  "file.paused": (event) =>
    `file paused: ${field(event, "file")} (${field(event, "code")})`,
  "file.unpaused": (event) => `file unpaused: ${field(event, "file")}`,
  "rule.paused": (event) => `rule paused: ${field(event, "rule")}`,
  "queue.ready": (event) =>
    `${field(event, "merge_count")} merge candidates, ${field(event, "report_count")} report only`,
  "step.done": (event) => `${event.step ?? "step"} finished`,
  "step.reused": (event) => `${event.step ?? "step"} reused`,
  "task.verdict": (event) => {
    const reasons = Array.isArray(event.data.reasons)
      ? event.data.reasons.filter(
          (reason) =>
            typeof reason === "string" && /^[RE]\d\d_[A-Z_]+$/u.test(reason),
        )
      : [];
    return `verdict ${field(event, "verdict")}${reasons.length ? ` ${reasons.join(", ")}` : ""}`;
  },
  "merge.done": (event) => `merged ${field(event, "merge_sha").slice(0, 7)}`,
  "merge.recovered": (event) =>
    `recovered merge ${field(event, "merge_sha").slice(0, 7)}`,
  "run.resumed": (event) =>
    `process stopped; resumed after ${field(event, "gap_seconds")} s`,
  "quota.wait": (event) => {
    if (event.data.guess === true)
      return "possible usage limit; waiting before retry";
    return `waiting for ${field(event, "window")} quota reset`;
  },
  "quota.resume": (event) =>
    `retrying after waiting ${field(event, "minutes_waited")} min`,
};

export function renderHumanLog(events: readonly RunEvent[]): string {
  return events
    .map((event) => {
      const ts = event.ts.slice(0, 19).replace("T", " ");
      const task =
        event.task_id && /^[a-f0-9]{12}$/u.test(event.task_id)
          ? `task ${event.task_id} `
          : "";
      const summary = summaries[event.event]?.(event) ?? event.event;
      return `${ts} IST  ${event.actor.padEnd(10)}  ${task}${summary}\n`;
    })
    .join("");
}

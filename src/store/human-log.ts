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
  "unattended.end": () => "unattended run ended",
  "queue.ready": (event) =>
    `${field(event, "merge_count")} merge candidates, ${field(event, "report_count")} report only`,
  "step.done": (event) => `${event.step ?? "step"} finished`,
  "step.reused": (event) => `${event.step ?? "step"} reused`,
  "task.verdict": (event) => `verdict ${field(event, "verdict")}`,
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

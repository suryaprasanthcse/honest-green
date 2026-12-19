import { canonicalJson, isDigest, isObject, sha256 } from "./canonical-json.js";
import { actors, eventNames, type RunEvent } from "./event-types.js";
import { steps } from "./keys.js";

export const genesis = "0".repeat(64);
export function eventHash(event: Omit<RunEvent, "hash">): string {
  return sha256(event.prev + canonicalJson(event));
}

function validFields(value: Record<string, unknown>): boolean {
  const {
    v,
    seq,
    ts,
    mono_ms,
    boot,
    pid,
    run_id,
    actor,
    event,
    data,
    task_id,
    step,
    idem,
  } = value;
  return (
    v === 1 &&
    typeof seq === "number" &&
    Number.isSafeInteger(seq) &&
    typeof ts === "string" &&
    typeof mono_ms === "number" &&
    Number.isSafeInteger(mono_ms) &&
    mono_ms >= 0 &&
    typeof boot === "string" &&
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof run_id === "string" &&
    actors.some((source) => source === actor) &&
    eventNames.some((name) => name === event) &&
    isObject(data) &&
    typeof data.process_start_ticks === "string" &&
    /^\d+$/u.test(data.process_start_ticks) &&
    (task_id === undefined || typeof task_id === "string") &&
    (step === undefined || steps.some((id) => id === step)) &&
    (idem === undefined || typeof idem === "string")
  );
}

export function decodeEvent(line: string): RunEvent {
  const value: unknown = JSON.parse(line);
  if (!isObject(value) || !validFields(value) || !isDigest(value.hash))
    throw new Error("Invalid event envelope");
  return value as RunEvent;
}

export function validLink(
  event: RunEvent,
  line: string,
  prev: string,
): boolean {
  const { hash, ...unsigned } = event;
  return (
    prev === event.prev &&
    eventHash(unsigned) === hash &&
    canonicalJson(event) === line
  );
}

const istOffset = 330 * 60_000;
export function formatIst(now: Date): string {
  return `${new Date(now.getTime() + istOffset).toISOString().slice(0, -1)}+05:30`;
}

export function parseIst(timestamp: string): number {
  const value = Date.parse(timestamp);
  if (!Number.isFinite(value) || formatIst(new Date(value)) !== timestamp)
    return Number.NaN;
  return value;
}

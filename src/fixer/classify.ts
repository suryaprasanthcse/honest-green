import { isObject } from "../store/canonical-json.js";

export interface ExitEvidence {
  exitCode: number | null;
  result?: unknown;
  stderr: string;
  nowMs: number;
  stopped?: "deadline" | "shutdown" | "output-cap" | "launch-error";
}
export type ExitKind =
  | "success"
  | "permission"
  | "incomplete"
  | "auth"
  | "quota"
  | "other"
  | "bad-flags"
  | "missing-session"
  | "connection"
  | "interrupted"
  | "timeout";
export interface FixerExit {
  kind: ExitKind;
  pattern: string | null;
  window: "5h" | "week" | null;
  resetMs: number | null;
  requests: number | null;
  hadToolSuccesses: boolean | null;
  possibleQuota: boolean;
}
const patterns = [
  [
    "auth",
    "sign-in",
    /\b(?:sign[ -]in|log[ -]?in|auth(?:entication)?|(?:refresh|access) token)\b[^\r\n]{0,70}\b(?:expired|revoked|replaced|invalid|required|failed)\b/iu,
  ],
  [
    "auth",
    "auth-required",
    /\b(?:not (?:signed|logged) in|unauthenticated|(?:sign|log) in again|invalid[_ -]grant|(?:http|status)\s{0,3}401)\b/iu,
  ],
  ["quota", "http-429", /\b429\b|\btoo many requests\b/iu],
  ["quota", "usage-limit", /\b(?:usage|message) limit\b/iu],
  ["quota", "rate-limit", /\brate[ -_]limit\b/iu],
  [
    "quota",
    "quota",
    /\b(?:quota|weekly limit|5[ -]hour limit|resource_exhausted|out of allowance)\b/iu,
  ],
  ["timeout", "timeout", /\b(?:timed out|time[ _-]?out|deadline exceeded)\b/iu],
] as const;

function resetTime(text: string, nowMs: number): number | null {
  const durations = [
    ...text.matchAll(
      /\b(?:retry|try again|reset(?:s)?)\s+(?:after|in)\s+((?:\d{1,5}\s*(?:days?|d|hours?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/giu,
    ),
  ]
    .map((match) => {
      const parts = [
        ...match[1]!.matchAll(
          /(\d{1,5})\s*(days?|d|hours?|h|minutes?|mins?|m|seconds?|secs?|s)\b/giu,
        ),
      ];
      if (!parts.length) return null;
      const scales: Record<string, number> = {
        d: 86_400_000,
        h: 3_600_000,
        m: 60_000,
        s: 1000,
      };
      return parts.reduce(
        (total, part) =>
          total + Number(part[1]) * scales[part[2]![0]!.toLowerCase()]!,
        0,
      );
    })
    .filter((value): value is number => value !== null);
  const dates = [
    ...text.matchAll(
      /\b(?:reset(?:s)?(?: at)?|retry at)\s+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))(?=\s|$|[),;])/giu,
    ),
  ];
  const resets = [
    ...durations.map((duration) => nowMs + duration),
    ...dates.map((date) => Date.parse(date[1]!)),
  ];
  const unique = [...new Set(resets)];
  if (unique.length !== 1) return null;
  if (durations.length && unique[0]! <= nowMs) return null;
  if (!durations.length) {
    const iso = dates[0]![1]!;
    const day = iso.slice(0, 10);
    const midnight = new Date(`${day}T00:00:00Z`);
    if (
      !Number.isFinite(midnight.getTime()) ||
      midnight.toISOString().slice(0, 10) !== day ||
      Number(iso.slice(11, 13)) > 23
    )
      return null;
    const reset = Date.parse(iso);
    return reset > nowMs ? reset : null;
  }
  return unique[0]! > nowMs ? unique[0]! : null;
}

function object(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}
function count(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return value;
  return null;
}
function metrics(value: Record<string, unknown>) {
  const requests = count(
    object(object(value.usage).turn).provider_request_attempts,
  );
  const toolCount = count(object(value.tools).successes);
  const flag = object(value.incomplete).had_tool_successes;
  let hadToolSuccesses: boolean | null =
    toolCount === null ? null : toolCount > 0;
  if (typeof flag === "boolean")
    hadToolSuccesses = flag || hadToolSuccesses === true;
  return {
    requests,
    hadToolSuccesses,
    possibleQuota:
      hadToolSuccesses === false && requests !== null && requests <= 1,
  };
}

const codes = new Map<number, ExitKind>([
  [0, "success"],
  [2, "bad-flags"],
  [3, "missing-session"],
  [75, "connection"],
]);
const known = new Map<string, readonly [number, ExitKind]>([
  ["success", [0, "success"]],
  ["permission_fail", [1, "permission"]],
  ["incomplete", [1, "incomplete"]],
  ["connection_lost", [75, "connection"]],
]);

function reported(
  input: ExitEvidence,
  value: Record<string, unknown>,
): ExitKind | undefined {
  if (Object.hasOwn(value, "exit_code") && value.exit_code !== input.exitCode)
    return "other";
  const entry = known.get(String(value.exit_classification));
  if (entry) return entry[0] === input.exitCode ? entry[1] : "other";
  if (value.exit_classification === "failure" && input.exitCode === 1)
    return undefined;
  if (
    value.exit_classification === "cancelled" &&
    [130, 143].includes(input.exitCode ?? -1)
  )
    return undefined;
  return "other";
}

function direct(
  input: ExitEvidence,
  value: Record<string, unknown>,
): ExitKind | undefined {
  if (input.stopped === "shutdown") return "interrupted";
  if (input.stopped === "deadline") return "timeout";
  if (input.stopped === "output-cap") return "other";
  if (input.exitCode === 2 || input.exitCode === 3)
    return codes.get(input.exitCode);
  if (input.stopped) return "other";
  if (input.result !== undefined) return reported(input, value);
  return codes.get(input.exitCode ?? -1);
}

function diagnostic(value: Record<string, unknown>, stderr: string): string {
  const outcome = object(value.outcome);
  const error = object(value.error);
  return [
    outcome.reason,
    outcome.message,
    outcome.error,
    error.message,
    value.error,
    value.message,
    stderr,
  ]
    .filter((v): v is string => typeof v === "string")
    .join("\n")
    .slice(0, 128_000);
}

export function classifyExit(input: ExitEvidence): FixerExit {
  const value = object(input.result);
  const base = {
    ...metrics(value),
    pattern: null,
    window: null,
    resetMs: null,
  };
  const fixed = direct(input, value);
  if (fixed) return { ...base, kind: fixed, possibleQuota: false };
  const text = diagnostic(value, input.stderr);
  const match = patterns.find(([, , re]) => re.test(text));
  if (!match) return { ...base, kind: "other" };
  const [kind, pattern] = match;
  if (kind !== "quota") return { ...base, kind, pattern };
  const resetMs = resetTime(text, input.nowMs);
  const window =
    /\bweek(?:ly)?\b/iu.test(text) ||
    (resetMs !== null && resetMs - input.nowMs > 5 * 60 * 60_000 + 10 * 60_000)
      ? "week"
      : "5h";
  return {
    ...base,
    kind,
    pattern,
    window,
    resetMs,
  };
}

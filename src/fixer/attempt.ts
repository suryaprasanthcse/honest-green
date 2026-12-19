import { policy } from "../config/policy.js";
import { heartbeatMs, quotaDelay, retryQuotaMs } from "./allowance.js";
import type { FixerExit } from "./classify.js";

export type Terminal =
  | "accepted"
  | "TIRION_FLAGS"
  | "E01_FIXER_TIMEOUT"
  | "E02_FIXER_ASKED"
  | "E03_FIXER_FAILED"
  | "E04_CONNECTION_LOST"
  | "E05_QUOTA"
  | "E09_SIGN_IN";
export type WaitReason = "connection" | "allowance" | "possible-limit";
export interface AttemptState {
  attempt: number;
  launch: number;
  resume: boolean;
  drops: number;
  guessed: boolean;
  recovered: boolean;
  wait: {
    from: number;
    until: number;
    reason: WaitReason;
    resetMs: number | null;
  } | null;
  terminal: Terminal | null;
}
export function initialAttempt(attempt = 1): AttemptState {
  return {
    attempt,
    launch: 1,
    resume: false,
    drops: 0,
    guessed: false,
    recovered: false,
    wait: null,
    terminal: null,
  };
}
export function nextFresh(
  state: AttemptState,
  exhausted: Terminal,
): AttemptState {
  return state.attempt >= policy.budget.attempts
    ? { ...state, wait: null, terminal: exhausted }
    : { ...initialAttempt(state.attempt + 1), guessed: state.guessed };
}
function resume(
  state: AttemptState,
  from: number,
  until: number,
  reason: WaitReason,
  resetMs: number | null = null,
): AttemptState {
  return {
    ...state,
    launch: state.launch + 1,
    resume: true,
    wait: { from, until, reason, resetMs },
  };
}
const terminal = {
  success: "accepted",
  "bad-flags": "TIRION_FLAGS",
  permission: "E02_FIXER_ASKED",
  auth: "E09_SIGN_IN",
} as const;
function direct(exit: FixerExit): Terminal | undefined {
  return terminal[exit.kind as keyof typeof terminal];
}
export function advanceAttempt(
  state: AttemptState,
  exit: FixerExit,
  now: number,
  wasResume: boolean,
): AttemptState {
  const observed = { ...state, wait: null };
  const final = direct(exit);
  if (final) return { ...observed, terminal: final };
  switch (exit.kind) {
    case "interrupted":
      return recoverAttempt(observed);
    case "timeout":
      return nextFresh(observed, "E01_FIXER_TIMEOUT");
    case "connection": {
      const drops = state.drops + 1;
      if (drops >= 3)
        return { ...observed, drops, terminal: "E04_CONNECTION_LOST" };
      return resume(
        { ...observed, drops },
        now,
        now + policy.fixer.reconnectMs[drops === 1 ? 0 : 1],
        "connection",
      );
    }
    case "quota":
      if (exit.window === "week") return { ...observed, terminal: "E05_QUOTA" };
      return resume(
        observed,
        now,
        quotaDelay(exit, now),
        "allowance",
        exit.resetMs,
      );
    case "missing-session":
      if (wasResume) return nextFresh(observed, "E03_FIXER_FAILED");
      break;
    case "other":
      if (exit.possibleQuota && !state.guessed)
        return resume(
          { ...observed, guessed: true },
          now,
          now + retryQuotaMs,
          "possible-limit",
        );
      break;
  }
  const fresh = nextFresh(observed, "E03_FIXER_FAILED");
  return { ...fresh, guessed: state.guessed };
}
export function recoverAttempt(state: AttemptState): AttemptState {
  if (state.recovered) return nextFresh(state, "E03_FIXER_FAILED");
  return {
    ...state,
    launch: state.launch + 1,
    resume: true,
    recovered: true,
    wait: null,
  };
}

export interface WaitClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  heartbeat: () => Promise<void>;
  signal?: AbortSignal;
}
export async function waitUntil(
  until: number,
  clock: WaitClock,
): Promise<boolean> {
  let beat = clock.now() + heartbeatMs;
  while (!clock.signal?.aborted && clock.now() < until) {
    await clock.sleep(Math.max(0, Math.min(beat, until) - clock.now()));
    if (clock.now() >= beat && !clock.signal?.aborted) {
      await clock.heartbeat();
      beat = clock.now() + heartbeatMs;
    }
  }
  return !clock.signal?.aborted;
}

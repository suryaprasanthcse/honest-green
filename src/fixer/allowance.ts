import { nightAllowance, policy } from "../config/policy.js";
import type { FixerExit } from "./classify.js";

export type NoFallback = { fallback: null };
export type AllowanceState = {
  disabled: "weekly" | "auth" | null;
  windows: Record<
    "5h" | "week",
    {
      used_basis_points: number | null;
      at_ms: number;
      reset_ms: number | null;
      source: "typed" | "estimated" | "limit_message";
    }
  >;
  applied: string[];
};
export const heartbeatMs = policy.fixer.heartbeatMs;
export const retryQuotaMs = policy.fixer.quotaRetryMs;
const graceMs = policy.fixer.quotaGraceMs;
export const initialAllowance = (
  left?: { fiveHour: number; weekly: number },
  now = 0,
): AllowanceState => {
  const window = (points: number | undefined) => ({
    used_basis_points: points === undefined ? null : 10_000 - points,
    at_ms: now,
    reset_ms: null,
    source: "typed" as const,
  });
  return {
    disabled: null,
    windows: { "5h": window(left?.fiveHour), week: window(left?.weekly) },
    applied: [],
  };
};
const weeklyCostWithMargin =
  (nightAllowance.solWeeklyBasisPoints * nightAllowance.marginPercent) / 100;
export function affordableTasks(weeklyLeft: number) {
  return Math.max(
    0,
    Math.floor(
      (weeklyLeft - nightAllowance.weeklyReserveBasisPoints) /
        weeklyCostWithMargin,
    ),
  );
}
export function preflightAllowance(
  state: AllowanceState,
  { fallback }: NoFallback,
): "start" | "E05_QUOTA" | "E09_SIGN_IN" {
  if (fallback !== null) throw new Error("Fixer fallback is disabled");
  if (state.disabled === "auth") return "E09_SIGN_IN";
  if (
    state.disabled === "weekly" ||
    affordableTasks(10_000 - (state.windows.week.used_basis_points ?? 0)) === 0
  )
    return "E05_QUOTA";
  return "start";
}
export function quotaDelay(exit: FixerExit, now: number): number {
  return exit.resetMs === null ? now + retryQuotaMs : exit.resetMs + graceMs;
}
export function recordAllowance(
  state: AllowanceState,
  launch: string,
  exit: FixerExit,
  now: number,
): AllowanceState {
  if (state.applied.includes(launch)) return state;
  const next = structuredClone(state);
  next.applied.push(launch);
  if (exit.kind === "auth") next.disabled = "auth";
  if (exit.kind === "quota" && exit.window) {
    next.windows[exit.window] = {
      used_basis_points: 10_000,
      at_ms: now,
      reset_ms: exit.resetMs,
      source: "limit_message",
    };
    if (exit.window === "week") next.disabled = "weekly";
  } else if (exit.kind === "success") {
    for (const [name, cost] of [
      ["5h", nightAllowance.solFiveHourBasisPoints],
      ["week", nightAllowance.solWeeklyBasisPoints],
    ] as const) {
      const window = next.windows[name];
      if (
        window.used_basis_points !== null &&
        window.source !== "limit_message"
      )
        next.windows[name] = {
          ...window,
          used_basis_points: Math.min(10_000, window.used_basis_points + cost),
          at_ms: now,
          source: "estimated",
        };
    }
    if (next.windows["5h"].source === "limit_message")
      next.windows["5h"] = {
        used_basis_points: null,
        at_ms: now,
        reset_ms: null,
        source: "estimated",
      };
  }
  return next;
}

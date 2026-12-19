import type { reasonCodes } from "../gatekeeper/reasons.js";
import type { CheckId, CheckResult } from "../store/verify.js";
import type { ReportFacts } from "./facts.js";
import type { TaskFacts } from "./tasks.js";
import type { Problem } from "./timeline.js";

export const reasonWords = {
  R01_GATE_NOT_PASSED: "SonarQube's quality gate did not pass.",
  R02_NEW_ISSUES: "The pull request introduced issues.",
  R03_TESTS_FAILED: "A previously passing test failed.",
  R04_TEST_COUNT_DROP: "The test count fell.",
  R05_NEW_SKIP: "A new skipped test appeared.",
  R06_NEW_XFAIL: "A new expected failure appeared.",
  R07_ASSERT_WEAKENED: "A test assertion was weakened.",
  R08_UNRELATED_FILE: "An unrelated file changed.",
  R09_FROZEN_FILE: "A protected file changed.",
  R10_SUPPRESSION_ADDED: "A suppression marker was added.",
  R11_CODE_DELETED: "Code or a public name was removed.",
  R12_DIFF_TOO_LARGE: "The patch exceeded its size limit.",
  R13_SHAPE_MISMATCH: "The patch did not match the required change shape.",
  R14_PY_FLOOR_FAILED: "The oldest supported Python check failed.",
  R15_EVIDENCE_STALE: "Evidence was missing or stale.",
  R16_EMPTY_PATCH: "The Fixer made no patch.",
  R17_COVERAGE_DROP: "Coverage fell below the required floor.",
  R18_RULE_NOT_ALLOWED: "The rule was not allowed for merging.",
  R19_INCOMPLETE_FIX: "At least one listed use remained.",
  E01_FIXER_TIMEOUT: "The Fixer timed out twice.",
  E02_FIXER_ASKED: "The Fixer requested unavailable permission.",
  E03_FIXER_FAILED: "The Fixer did not finish successfully.",
  E04_CONNECTION_LOST: "The model connection failed repeatedly.",
  E05_QUOTA: "The model allowance was exhausted.",
  E06_SONAR_TIMEOUT: "SonarQube did not analyse the change in time.",
  E07_BASE_MOVED: "The fork's main branch moved during the task.",
  E08_ISSUE_GONE: "The issue was no longer open.",
  E09_SIGN_IN: "The model provider sign-in failed.",
} satisfies Record<(typeof reasonCodes)[number], string>;

export function inert(value: string | null, limit = 240): string {
  return (value ?? "not measured")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, limit)
    .replace(
      /[&\x5b\x5d<>`!|\\*_~@]/gu,
      (symbol) => `&#${symbol.charCodeAt(0)};`,
    )
    .replace(/:\/\//gu, "&#58;//")
    .replace(/www\./giu, (prefix) => `${prefix.slice(0, -1)}&#46;`);
}

const ist = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export function clock(value: string | null): string {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? ist.format(time) : "not measured";
}
export function duration(
  ms: number | null,
  round: (minutes: number) => number,
): string {
  if (ms === null) return "not measured";
  const minutes = round(ms / 60_000);
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export const meanings: Record<CheckId, string> = {
  V1: "chain",
  V2: "sequence",
  V3: "duration",
  V4: "gaps",
  V5: "unattended",
  V6: "duplicates",
  V7: "accounting",
  V8: "merges",
  V9: "timestamps",
};
export function checkName({ id }: CheckResult) {
  return `${id} (${meanings[id]})`;
}
export function skipped(checks: CheckResult[]) {
  const offline = checks.filter(({ detail }) => detail === "offline");
  const unreachable = checks.filter(
    ({ detail }) => detail === "service unreachable",
  );
  return (
    [
      ...(offline.length
        ? [`${offline.map(checkName).join(" and ")} skipped offline`]
        : []),
      ...(unreachable.length
        ? [
            `${unreachable.map(checkName).join(" and ")} not checked (service unreachable)`,
          ]
        : []),
    ].join("\n") || null
  );
}
export function sentence(facts: ReportFacts) {
  const { counts: c, unattended, brokenLog, finished, verification } = facts;
  const states: string[] = [];
  if (brokenLog) states.push("Event log broken");
  if (!finished) states.push("run not finished");
  if (unattended.stopReason && unattended.stopReason !== "planned_end")
    states.push("stopped early");
  const failed = verification.filter(({ status }) => status === "FAIL");
  if (failed.length)
    states.push(
      `verification failed (${failed.map((check) => `${checkName(check)} FAIL`).join(", ")})`,
    );
  if (
    verification.some(
      ({ status, detail }) => status === "SKIPPED" && detail === "offline",
    )
  )
    states.push("remote checks skipped offline");
  if (states.length)
    states[0] = states[0]!.charAt(0).toUpperCase() + states[0]!.slice(1);
  return `${[...states, `${c.merged} merged, ${c.wouldMerge} would merge, ${c.refused} refused, ${c.deferred} deferred`].join("; ")}.`;
}

export function issueLabel({ issue }: TaskFacts) {
  const label = [inert(issue.rule)];
  if (issue.line !== null) label.push(`line ${issue.line}`);
  return `${label.join(", ")}${issue.name ? ` — ${inert(issue.name)}` : ""}`;
}
export function reason(code: string) {
  return Object.hasOwn(reasonWords, code)
    ? reasonWords[code as keyof typeof reasonWords]
    : "The task did not pass its checks.";
}
export function refusal(task: TaskFacts) {
  const sentences = task.reasons.map(reason);
  if (task.claim)
    sentences.push(
      `Fixer's claim: “${inert(task.claim, 160).replace(/[“”]/gu, "'")}”`,
    );
  return sentences.join(" ") || "Reason not measured.";
}
export function whyNotMerged(
  task: TaskFacts,
  mode: string | null,
  stoppedAt: number | null,
) {
  if (task.issue.reportOnly)
    return "Passed checks; this rule is report-only even in merge mode.";
  if (mode === "watch") return "Passed checks; watch-only mode does not merge.";
  if (stoppedAt !== null && stoppedAt < (task.verdictSequence ?? task.start))
    return "Passed checks; merging stopped earlier in the run.";
  return "Passed checks; merging was not performed.";
}

export function describeProblem(problem: Problem) {
  const when = `${clock(problem.time)} IST — `;
  if (problem.kind === "crash") {
    const gap =
      problem.gap === null
        ? "after an unmeasured gap"
        : `after ${problem.gap} seconds`;
    return `${when}process crash resumed ${gap}${problem.orphanStopped ? "; orphan process stopped" : ""}.`;
  }
  const task = problem.task ? ` on task ${inert(problem.task)}` : "";
  const detail = [problem.reason, problem.detail]
    .filter((part) => part !== null)
    .map((part) => inert(part))
    .join("; ");
  return `${when}${problem.label}${task}${detail ? `: ${detail}` : ""}.`;
}

export function allowance(
  value: ReportFacts["budget"]["fiveHour"]["end"],
  when: string,
) {
  if (!value) return `not measured at ${when}`;
  const source =
    value.source === "limit_message"
      ? "from a limit message"
      : inert(value.source);
  return `${value.percent}% used at ${when} (${source})`;
}

import type { ReportFacts } from "./facts.js";
import { isCommitSha, isFork } from "../store/evidence-types.js";
import type { TaskFacts } from "./tasks.js";
import {
  allowance,
  checkName,
  clock,
  describeProblem,
  duration,
  inert,
  issueLabel,
  refusal,
  sentence,
  skipped,
  whyNotMerged,
} from "./sentences.js";

function link(task: TaskFacts) {
  return task.pr ? `[PR](${task.pr})` : "—";
}
function commitLink(task: TaskFacts, fork: string | null) {
  return task.commit && fork && isFork(fork) && isCommitSha(task.commit)
    ? `[${task.commit.slice(0, 7)}](https://github.com/${fork}/commit/${task.commit})`
    : inert(task.commit);
}
function verifyCommand(facts: ReportFacts) {
  const config = facts.verificationCommand;
  return [
    "nightshift verify-run",
    inert(facts.runId),
    ...(config.minHours < 6 ? ["--min-hours", String(config.minHours)] : []),
    "--runs-root",
    "..",
    ...(config.offline ? ["--offline"] : []),
  ].join(" ");
}
function row(cells: string[]) {
  return `| ${cells.join(" | ")} |`;
}
function table(heading: string, columns: string[], rows: string[][]) {
  return [
    "",
    `## ${heading}`,
    row(columns),
    row(columns.map(() => "---")),
    ...rows.map(row),
  ];
}
function bullets(heading: string, items: string[]) {
  return [
    "",
    `## ${heading}`,
    ...(items.length ? items : ["Nothing"]).map((item) => `- ${item}`),
  ];
}
function quantity(value: number | null) {
  return value === null ? "not measured" : String(value);
}

function needsYou(facts: ReportFacts) {
  const items = facts.verification
    .filter(({ status }) => status === "FAIL")
    .map((check) => `${checkName(check)} FAIL: ${inert(check.detail)}.`);
  const unreachable = facts.verification.some(
    ({ status, detail }) =>
      status === "SKIPPED" && detail === "service unreachable",
  );
  if (unreachable)
    items.push(
      `Remote checks unavailable; run \`${verifyCommand(facts)}\` to check them.`,
    );
  for (const task of facts.tasks) {
    if (task.outcome !== "merged" || task.confirmation === "confirmed")
      continue;
    const why = task.confirmationReason
      ? `: ${inert(task.confirmationReason)}`
      : "";
    items.push(
      `Check merge of ${issueLabel(task)}; SonarQube confirmation is ${inert(task.confirmation)}${why}. ${link(task)}`,
    );
  }
  return items;
}

function problems(facts: ReportFacts) {
  const items = facts.problems.map((problem) => ({
    time: problem.time,
    message: describeProblem(problem),
  }));
  if (
    facts.unattended.stopReason &&
    facts.unattended.stopReason !== "planned_end"
  ) {
    const time = facts.unattended.end ?? "";
    items.push({
      time,
      message: `${clock(time)} IST — stopped early: ${inert(facts.unattended.stopReason)}.`,
    });
  }
  for (const task of facts.tasks) {
    const time = task.time ?? "";
    if (
      !task.published &&
      ["unaccounted", "merged", "wouldMerge", "refused"].includes(task.outcome)
    )
      items.push({
        time,
        message: `${clock(time)} IST — task ${inert(task.id)} has no recorded terminal event.`,
      });
    if (task.outcome === "merged" && task.confirmation === "unconfirmed")
      items.push({
        time,
        message: `${clock(time)} IST — unconfirmed merge of ${issueLabel(task)}.`,
      });
    for (const flaky of task.witness.flaky) {
      const at = task.witness.time ?? time;
      items.push({
        time: at,
        message: `${clock(at)} IST — flaky test ${inert(flaky.test)} (Python ${inert(flaky.python)}).`,
      });
    }
    for (const code of task.reasons.filter((item) =>
      ["E01_FIXER_TIMEOUT", "E06_SONAR_TIMEOUT"].includes(item),
    ))
      items.push({
        time,
        message: `${clock(time)} IST — timeout on ${issueLabel(task)} (${code}).`,
      });
  }
  return items
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || 0)
    .map(({ message }) => message);
}

function taskTables(facts: ReportFacts) {
  return [
    ...table(
      "Merged",
      [
        "Time",
        "Issue",
        "File",
        "Pull request",
        "Commit",
        "Tests before → after",
        "Confirmed by SonarQube",
      ],
      facts.tasks
        .filter(({ outcome }) => outcome === "merged")
        .map((task) => [
          clock(task.mergedAt ?? task.time),
          issueLabel(task),
          inert(task.issue.file),
          link(task),
          commitLink(task, facts.fork),
          `${quantity(task.witness.before)} → ${quantity(task.witness.after)}`,
          inert(task.confirmation),
        ]),
    ),
    ...table(
      "Refused",
      [
        "Time",
        "Issue",
        "File",
        "Codes",
        "In plain words",
        "SonarQube result on its own",
      ],
      facts.tasks
        .filter(({ outcome }) => outcome === "refused")
        .map((task) => [
          clock(task.time),
          issueLabel(task),
          inert(task.issue.file),
          task.reasons
            .map((code) =>
              /^[RE]\d{2}_[A-Z_]+$/u.test(code) ? code : inert(code),
            )
            .join(", "),
          refusal(task),
          inert(task.sonar.gate ?? "not run"),
        ]),
    ),
    ...table(
      "Would have merged",
      ["Issue", "File", "Pull request", "Why it was not merged"],
      facts.tasks
        .filter(({ outcome }) => outcome === "wouldMerge")
        .map((task) => [
          issueLabel(task),
          inert(task.issue.file),
          link(task),
          whyNotMerged(task, facts.mode, facts.mergingStoppedAt),
        ]),
    ),
  ];
}

function weakSpots({ weakSpots: w }: ReportFacts) {
  const sonar =
    w.measured === 0
      ? "Coverage and duplication gate conditions: not measured"
      : `SonarQube did not evaluate coverage or duplication on ${w.missingConditions} of ${w.measured} changes with saved gate conditions`;
  const unavailable =
    w.measured < w.changes
      ? `; conditions unavailable on ${w.changes - w.measured} changes`
      : "";
  const hours =
    w.withoutTimestampHours === null
      ? "Hours with no outside timestamp: not measured"
      : `${w.withoutTimestampHours} ${w.withoutTimestampHours === 1 ? "hour" : "hours"} had no outside timestamp`;
  return [
    "",
    "## Weak spots in tonight's evidence",
    `- ${sonar}${unavailable}.`,
    `- ${hours}.`,
  ];
}
function budget({ budget: b }: ReportFacts) {
  const model =
    b.models
      .map(({ provider, name }) => `${inert(provider)}, ${inert(name)}`)
      .join("; ") || "not measured";
  const window = ({ start, end }: typeof b.fiveHour) =>
    `${allowance(start, "the start")}, ${allowance(end, "the end")}`;
  return [
    "",
    "## Budget",
    `Model: ${model}. 5-hour window: ${window(b.fiveHour)}. Weekly window: ${window(b.week)}.`,
    `Time waiting for the allowance: ${duration(b.allowanceWaitMs, Math.floor)}. Time holding merges: ${duration(b.mergeHoldMs, Math.floor)}. Time idle: ${duration(b.idleMs, Math.floor)}.`,
  ];
}
function checks(facts: ReportFacts) {
  const { verification } = facts;
  const statuses = verification.map((check) => {
    if (
      check.id === "V3" &&
      facts.verificationCommand.plannedHours !== null &&
      facts.verificationCommand.minHours < 6 &&
      check.status === "PASS"
    )
      return `${checkName(check)} PASS for the planned ${duration(facts.verificationCommand.plannedHours * 3_600_000, Math.round)}; a full night needs 6h`;
    if (check.status === "SKIPPED")
      return `${checkName(check)} not checked (service unreachable)`;
    return `${checkName(check)} ${check.status}`;
  });
  const shownStatuses = statuses.filter(
    (_, index) => verification[index]?.status !== "SKIPPED",
  );
  const notChecked = verification
    .filter(
      ({ status, detail }) =>
        status === "SKIPPED" && detail === "service unreachable",
    )
    .map((check) => `${checkName(check)} not checked (service unreachable)`);
  const offline = skipped(
    verification.filter(
      ({ status, detail }) => status === "SKIPPED" && detail === "offline",
    ),
  );
  const offlineOnly = verification.some(
    ({ status, detail }) => status === "SKIPPED" && detail === "offline",
  );
  return [
    "",
    "## Check it yourself",
    "From this run's folder:",
    `\`${verifyCommand(facts)}\` gave: ${shownStatuses.join(" · ")}`,
    ...(offlineOnly && offline ? [offline] : []),
    ...(notChecked.length ? [notChecked.join(" · ")] : []),
  ];
}

export function renderReport(facts: ReportFacts): string {
  const { counts: c, unattended: u } = facts;
  const title =
    facts.mode === "watch" && c.merged === 0
      ? " · Watch-only: nothing was merged"
      : "";
  const mode = facts.mode === "watch" ? "watch-only" : inert(facts.mode);
  return [
    `# Morning report, ${inert(facts.date?.slice(0, 10) ?? null)} · run ${inert(facts.runId)}${title}`,
    "",
    sentence(facts),
    "",
    `**Mode:** ${mode}    **Unattended:** ${duration(u.durationMs, Math.round)}, ${clock(u.start)} to ${clock(u.end)} IST`,
    `**Merged:** ${c.merged}   **Would merge:** ${c.wouldMerge}   **Refused:** ${c.refused}   **Deferred:** ${c.deferred}   **Not started:** ${quantity(c.notStarted)}`,
    ...bullets("Needs you", needsYou(facts)),
    ...bullets("What went wrong", problems(facts)),
    ...taskTables(facts),
    ...weakSpots(facts),
    ...budget(facts),
    ...checks(facts),
    "",
  ].join("\n");
}

import { compareCodeUnits } from "../store/canonical-json.js";
import { makeTaskId } from "../store/keys.js";
import { policy } from "../config/policy.js";
import { evaluateEligibility } from "./eligibility.js";
import type {
  CanonicalIssue,
  EligibilityContext,
  QueueTask,
  RejectedIssue,
} from "./types.js";

function compareTasks(a: CanonicalIssue, b: CanonicalIssue): number {
  return (
    (a.effort_min ?? 0) - (b.effort_min ?? 0) ||
    compareCodeUnits(a.file ?? "", b.file ?? "") ||
    (b.line ?? 0) - (a.line ?? 0) ||
    compareCodeUnits(a.issue_key, b.issue_key)
  );
}
export function buildQueue(
  issues: readonly CanonicalIssue[],
  context: EligibilityContext,
): { queue: QueueTask[]; rejected: RejectedIssue[] } {
  const merge: CanonicalIssue[] = [];
  const report: CanonicalIssue[] = [];
  const rejected: RejectedIssue[] = [];
  for (const issue of issues) {
    const result = evaluateEligibility(issue, context);
    if (!result.eligible) {
      const { issue_key, rule, file, line } = issue;
      rejected.push({ issue_key, rule, file, line, reason: result.reason });
      continue;
    }
    (policy.allowlist[issue.rule as keyof typeof policy.allowlist].merge
      ? merge
      : report
    ).push(issue);
  }
  merge.sort(compareTasks);
  report.sort(compareTasks);
  const interleaved: CanonicalIssue[] = [];
  while (merge.length || report.length) {
    if (merge.length) interleaved.push(merge.shift()!);
    if (report.length) interleaved.push(report.shift()!);
  }
  const queue = interleaved.map((issue) => ({
    task_id: makeTaskId(context.projectKey, issue.issue_key),
    issue_key: issue.issue_key,
    rule: issue.rule,
    file: issue.file!,
    effort_min: issue.effort_min!,
    line: issue.line,
  }));
  rejected.sort((a, b) => compareCodeUnits(a.issue_key, b.issue_key));
  return { queue, rejected };
}

import { policy, policySha256 } from "../config/policy.js";
import type {
  CanonicalIssue,
  EarlierVerdict,
  EligibilityContext,
  EligibilityReason,
} from "./types.js";

export function frozen(path: string): boolean {
  const parts = path.split("/");
  return (
    (policy.frozenDotFiles && parts.some((part) => part.startsWith("."))) ||
    policy.frozenPaths.some((pattern) => {
      if (pattern.startsWith("**/"))
        return (
          path.endsWith(pattern.slice(3)) || parts.includes(pattern.slice(3))
        );
      if (pattern.endsWith("/**")) return parts.includes(pattern.slice(0, -3));
      return path === pattern;
    })
  );
}
function expectedUses(message: string | null): number | null {
  if (message === null) return null;
  const trimmed = message.trimEnd();
  const text = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  const suffix = / times?$/iu.exec(text.slice(-6));
  if (!suffix) return null;
  const end = text.length - suffix[0].length;
  let start = end;
  while (/\d/u.test(text[start - 1] ?? "")) start -= 1;
  if (start === end || /\w/iu.test(text[start - 1] ?? "")) return null;
  if (!/duplicating this literal\b/iu.test(text.slice(0, start))) return null;
  return Number(text.slice(start, end));
}
function samePolicy(version: string | undefined): boolean {
  return version === policy.version || version === policySha256;
}
function alreadyJudged(
  issue: CanonicalIssue,
  verdict: EarlierVerdict,
): boolean {
  if (verdict.issue_key !== issue.issue_key) return false;
  if (verdict.verdict === "MERGED") return true;
  return (
    verdict.verdict === "REFUSED" &&
    verdict.prompt_version === policy.taskIr.promptVersion &&
    samePolicy(verdict.policy_version)
  );
}
function structuralRejection(issue: CanonicalIssue): EligibilityReason | null {
  if (!Object.hasOwn(policy.allowlist, issue.rule))
    return "R18_RULE_NOT_ALLOWED";
  if (!issue.file?.startsWith("arrow/")) return "P3_LANGUAGE_OR_PATH";
  if (issue.cross_file) return "P3_CROSS_FILE";
  if (frozen(issue.file)) return "P3_FROZEN_PATH";
  if (issue.effort_min === null || issue.effort_min > policy.effortLimitMin)
    return "P3_EFFORT_LIMIT";
  return null;
}
function remainingRejection(
  issue: CanonicalIssue,
  context: EligibilityContext,
): EligibilityReason | null {
  if (
    issue.uses.length - Number(issue.text_range !== null) >
    policy.maxSecondaryLocations
  )
    return "P3_SECONDARY_LOCATION_LIMIT";
  if (
    issue.rule === "python:S1192" &&
    expectedUses(issue.message) !== issue.uses.length
  )
    return "P3_USE_COUNT_MISMATCH";
  if (issue.status !== "OPEN" && issue.status !== "CONFIRMED")
    return "P3_STATUS";
  if (context.earlierVerdicts.some((verdict) => alreadyJudged(issue, verdict)))
    return "P3_ALREADY_JUDGED";
  return null;
}
export function evaluateEligibility(
  issue: CanonicalIssue,
  context: EligibilityContext,
): { eligible: true } | { eligible: false; reason: EligibilityReason } {
  const reason =
    structuralRejection(issue) ?? remainingRejection(issue, context);
  return reason ? { eligible: false, reason } : { eligible: true };
}

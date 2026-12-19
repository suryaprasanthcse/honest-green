import { policy } from "../config/policy.js";
import type { AnalysisData, P12Data } from "../store/event-types.js";
import {
  issueState,
  mainSnapshot,
  type Clock,
  type SonarService,
} from "./sonar-check.js";

const minute = 60_000;
type Notice = (
  event: "merge.hold" | "merge.hold_ended" | "merging.stopped",
  reason: string,
) => Promise<void>;
type Persist = (result: Confirmation) => Promise<void>;
const noPersistence: Persist = async () => {};
export type Confirmation =
  | (AnalysisData & {
      scope: "main";
      confirm: "confirmed" | "unconfirmed";
      reason: string;
    })
  | { analysis: null; confirm: "unconfirmed"; reason: string };

async function checkMain(
  merge: P12Data,
  sonar: SonarService,
  issue: string,
  knownIssueKeys: ReadonlySet<string> | undefined,
  earliest: number,
  latest: number,
) {
  const analysis = mainSnapshot(await sonar.analyses(), merge.merge_sha);
  if (!analysis) return null;
  const time = Date.parse(analysis.date);
  if (time < earliest || time > latest) return null;
  const reason = await mainIssueReason(sonar, issue, knownIssueKeys);
  const current = mainSnapshot(await sonar.analyses(), merge.merge_sha);
  if (current?.key !== analysis.key || current.date !== analysis.date)
    return null;
  return { analysis, reason };
}

async function mainIssueReason(
  sonar: SonarService,
  issue: string,
  knownIssueKeys: ReadonlySet<string> | undefined,
) {
  if (!knownIssueKeys) return "unreadable_intake";
  try {
    const state = issueState(await sonar.issue(issue), issue, sonar.project);
    const data = (await sonar.mainIssues()) as {
      total: number;
      issues: Array<{ key: string }>;
    };
    if (!Array.isArray(data.issues) || data.issues.length !== data.total)
      return "unreadable_main_issues";
    if (data.issues.some((row) => !knownIssueKeys.has(row.key)))
      return "new_main_issues";
    if (data.issues.some((row) => row.key === issue)) return "issue_still_open";
    return state === "FIXED" ? "FIXED" : (state ?? "unknown_issue");
  } catch {
    return "unreadable_main_issues";
  }
}

export async function announceConfirmation(
  result: Confirmation,
  hold: boolean,
  notice: Notice,
) {
  if (result.confirm === "unconfirmed")
    await notice("merging.stopped", result.reason);
  else if (hold) await notice("merge.hold_ended", "FIXED");
}

async function finalize(
  result: Confirmation,
  hold: boolean,
  notice: Notice,
  persist: Persist,
) {
  await persist(result);
  await announceConfirmation(result, hold, notice);
  return result;
}

function analysisResult(
  sonar: SonarService,
  found: NonNullable<Awaited<ReturnType<typeof checkMain>>>,
): Confirmation {
  const { analysis, reason } = found;
  return {
    project: sonar.project,
    scope: "main",
    analysis_id: analysis.key,
    analysed_sha: analysis.revision,
    analysed_at: analysis.date,
    reason,
    confirm: reason === "FIXED" ? "confirmed" : "unconfirmed",
  };
}

export async function confirmMerge(
  merge: P12Data,
  issue: string,
  sonar: SonarService,
  clock: Clock,
  notice: Notice,
  priorHold = false,
  persist: Persist = noPersistence,
  knownIssueKeys?: ReadonlySet<string>,
  taskDeadline = Infinity,
): Promise<Confirmation> {
  const merged = Date.parse(merge.merged_at);
  if (!Number.isFinite(merged) || merged > clock.now())
    throw new Error("Invalid GitHub merge time");
  const holdAt = merged + 15 * minute;
  const end = Math.min(merged + 45 * minute, taskDeadline);
  let hold = priorHold;
  while (clock.now() <= end) {
    if (!hold && clock.now() >= holdAt) {
      await notice("merge.hold", "waiting_for_main_analysis");
      hold = true;
    }
    const found = await checkMain(
      merge,
      sonar,
      issue,
      knownIssueKeys,
      merged,
      Math.min(end, clock.now()),
    ).catch(() => null);
    if (found && clock.now() <= end)
      return finalize(analysisResult(sonar, found), hold, notice, persist);
    const until = hold ? end : holdAt;
    const delay = Math.min(policy.analysisPollMs, until - clock.now());
    if (delay <= 0) break;
    await clock.sleep(delay);
  }
  return finalize(
    {
      analysis: null,
      confirm: "unconfirmed",
      reason: end === taskDeadline ? "night_deadline" : "main_analysis_timeout",
    },
    hold,
    notice,
    persist,
  );
}

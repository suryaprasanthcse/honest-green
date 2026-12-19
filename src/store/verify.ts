import { join } from "node:path";
import type { VerificationEvidence } from "./evidence-types.js";
import { readEvents } from "./events.js";
import {
  meetsDuration,
  queueAccounted,
  selectWindow,
  unattended,
  uniqueCompletions,
  validSequence,
  withinGaps,
} from "./verify-local.js";
import { verifyMerges } from "./verify-merges.js";
import { verifyTimeline } from "./verify-timeline.js";

export type { VerificationEvidence } from "./evidence-types.js";
export interface VerifyOptions {
  runDir: string;
  runId: string;
  minHours?: number;
  maxGapMin?: number;
  offline?: boolean;
  evidence?: VerificationEvidence;
  warning?: (message: string) => void;
  unreachableAsSkipped?: boolean;
}
export type CheckId = `V${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;
export interface CheckResult {
  id: CheckId;
  status: "PASS" | "FAIL" | "SKIPPED";
  detail: string;
}

function serviceUnavailable(error: unknown) {
  if (error instanceof TypeError) return true;
  if (
    error instanceof Error &&
    ["AbortError", "TimeoutError"].includes(error.name)
  )
    return true;
  return (
    error instanceof Error &&
    /Evidence service returned HTTP (?:408|429|5\d\d)/u.test(error.message)
  );
}

function check(id: CheckId, ok: boolean, detail: string): CheckResult {
  return { id, status: ok ? "PASS" : "FAIL", detail };
}

async function remoteCheck(
  options: VerifyOptions,
  id: CheckId,
  detail: string,
  verify: (evidence: VerificationEvidence) => Promise<boolean>,
): Promise<CheckResult> {
  if (options.offline) return { id, status: "SKIPPED", detail: "offline" };
  if (!options.evidence)
    return check(id, false, "no remote evidence adapter configured");
  try {
    return check(id, await verify(options.evidence), detail);
  } catch (error) {
    return options.unreachableAsSkipped && serviceUnavailable(error)
      ? { id, status: "SKIPPED", detail: "service unreachable" }
      : check(
          id,
          false,
          `${detail}: evidence unavailable, incomplete, or inconsistent`,
        );
  }
}

export async function verifyRun(
  options: VerifyOptions,
): Promise<CheckResult[]> {
  const { runDir, runId } = options;
  const snapshot = await readEvents(join(runDir, "events.jsonl"));
  const { events, problem } = snapshot;
  if (snapshot.tail.length)
    options.warning?.(
      "Ignoring unterminated event suffix; resume to archive it",
    );
  const window = selectWindow(events, runId);
  return [
    check("V1", events.length > 0 && !problem, problem ?? "hash chain"),
    check("V2", validSequence(events), "sequence and clock order"),
    check(
      "V3",
      meetsDuration(window, options.minHours ?? 6),
      "unattended duration",
    ),
    check("V4", withinGaps(events, options.maxGapMin ?? 10), "maximum log gap"),
    check("V5", unattended(window), "closed stdin and supervised restarts"),
    check("V6", uniqueCompletions(events), "unique step completions"),
    check("V7", queueAccounted(events), "queue accounting"),
    ...(await Promise.all([
      remoteCheck(options, "V8", "fork merge census", (evidence) =>
        verifyMerges(events, evidence),
      ),
      remoteCheck(options, "V9", "server times and PR anchors", (evidence) =>
        verifyTimeline(events, evidence),
      ),
    ])),
  ];
}

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { policy } from "../config/policy.js";
import { openRunStore, type RunStore } from "../store/run-store.js";
import { canonicalizePages } from "./canonicalize.js";
import { collectEarlierVerdicts } from "./earlier-verdicts.js";
import {
  intakeFolder,
  readIntakeSource,
  savedFolder,
  saveSource,
  verifySource,
  type IntakeSource,
  type SourceOptions,
} from "./intake-source.js";
import {
  commitDeal,
  finishedP3,
  publishDeal,
  reuseDeal,
  writeIntakeSteps,
  type Deal,
} from "./intake-steps.js";
import { loadPauseState, savePauseState } from "./pauses.js";
import { buildQueue } from "./queue.js";
import type { CanonicalIssue, EarlierVerdict } from "./types.js";

export { loadPauseState, savePauseState } from "./pauses.js";
export type IntakeOptions = SourceOptions & {
  runDir: string;
  runId?: string;
  stdinClosed: boolean;
  earlierVerdicts?: EarlierVerdict[];
  knownValues?: string[];
};
export type IntakeResult = Deal & {
  runId: string;
  issues: CanonicalIssue[];
  total: number;
  analysisSha: string;
};

export function createRunId(now = new Date()): string {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return `${ist
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "")}-${randomBytes(2).toString("hex")}`;
}

export async function intake(options: IntakeOptions): Promise<IntakeResult> {
  if (!options.fork || !options.projectKey)
    throw new Error("Explicit fork and project key are required");
  const { runDir } = options;
  const runId = options.runId ?? createRunId();
  let saved: Awaited<ReturnType<typeof finishedP3>> = null;
  let source: IntakeSource | undefined;
  let announced = false;
  const store = await openRunStore({
    runDir,
    runId,
    launch: async (prior) => {
      saved = await finishedP3(runDir, runId);
      announced = prior.some(({ event }) => event === "queue.ready");
      const launch = { stdin_closed: options.stdinClosed };
      if (saved) return launch;
      source = await readIntakeSource(options);
      if (options.from || prior.length > 0) return launch;
      // An offline copy cannot establish the fork's current main at launch.
      return {
        ...launch,
        fork: options.fork,
        branch: policy.mainBranch,
        main_start_sha: source.analysisSha,
      };
    },
    ...(options.knownValues ? { knownValues: options.knownValues } : {}),
  });
  try {
    return await intakeInto(store, options, runId, announced, source, saved);
  } finally {
    await store.close();
  }
}

export async function intakeInto(
  store: RunStore,
  options: IntakeOptions,
  runId: string,
  announced: boolean,
  source?: IntakeSource,
  saved?: Awaited<ReturnType<typeof finishedP3>>,
): Promise<IntakeResult> {
  const { runDir } = options;
  saved ??= await finishedP3(runDir, runId);
  source ??= saved
    ? verifySource(await savedFolder(join(runDir, intakeFolder)))
    : await readIntakeSource(options);
  const { total, analysisSha } = source;
  const issues = canonicalizePages(
    source.saved.pages.map((page) => page.value),
    options.projectKey,
  );
  const output = saved
    ? await reuseDeal(store, saved)
    : await newDeal(store, options, runId, source, issues);
  const deal = await publishDeal(store, runDir, output, issues, announced);
  await savePauseState(store, await loadPauseState(runDir));
  return { runId, issues, ...deal, total, analysisSha };
}

async function newDeal(
  store: Awaited<ReturnType<typeof openRunStore>>,
  options: IntakeOptions,
  runId: string,
  source: IntakeSource,
  issues: CanonicalIssue[],
) {
  await saveSource(store, source.saved);
  await writeIntakeSteps(store, runId, source, issues);
  const earlier =
    options.earlierVerdicts ?? (await collectEarlierVerdicts(options.runDir));
  return commitDeal(
    store,
    runId,
    issues,
    earlier,
    buildQueue(issues, {
      earlierVerdicts: earlier,
      projectKey: options.projectKey,
    }),
  );
}

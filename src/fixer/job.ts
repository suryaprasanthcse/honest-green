import { availableParallelism, freemem } from "node:os";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isProcessIdentity } from "../store/process-identity.js";
import { readEvents } from "../store/events.js";
import type { JsonObject } from "../store/canonical-json.js";
import {
  initialAllowance,
  preflightAllowance,
  recordAllowance,
  type AllowanceState,
} from "./allowance.js";
import {
  advanceAttempt,
  initialAttempt,
  nextFresh,
  recoverAttempt,
  waitUntil,
  type AttemptState,
  type Terminal,
} from "./attempt.js";
import { loadJson, objectValue, taskPath, type RunFiles } from "./files.js";
import {
  launchAttempt,
  launchName,
  readReceipt,
  recoverRawLaunch,
  type LaunchDeps,
  type Receipt,
} from "./launch.js";
import { outerTimeout, stopOrphan } from "./process.js";
import { policy } from "../config/policy.js";
import {
  openWorktree,
  prepareWorktree,
  type WorktreeOptions,
} from "./worktree.js";

const activeLimit = policy.fixer.activeLimitMs;
export interface JobState {
  minimumAttempt: number;
  state: AttemptState;
  activeMs: number;
}
export type JobDeps = LaunchDeps & {
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  stop?: typeof stopOrphan;
  plannedEnd: number;
  night?: boolean;
};
export type FixReceipt = {
  status: Terminal;
  attempt: number;
  finishedAt: string;
  cannotFix: boolean;
};
export class TaskInterrupted extends Error {}
const statePath = "06-fix/state.json";
export async function readJob(files: RunFiles): Promise<JobState> {
  const saved = await loadJson(taskPath(files, statePath));
  if (saved === null)
    return { minimumAttempt: 1, state: initialAttempt(), activeMs: 0 };
  const record = objectValue(saved);
  const state = objectValue(record.state);
  if (
    ![1, 2].includes(Number(record.minimumAttempt)) ||
    ![1, 2].includes(Number(state.attempt)) ||
    !Number.isSafeInteger(state.launch) ||
    Number(state.launch) < 1 ||
    !Number.isSafeInteger(record.activeMs)
  )
    throw new Error("Invalid persisted Fixer cursor");
  return saved as JobState;
}
export async function saveJob(files: RunFiles, job: JobState): Promise<void> {
  const { state } = job;
  await files.store.writeArtifact(`${files.prefix}/${statePath}`, {
    ...job,
    state: { ...state, wait: state.wait && { ...state.wait } },
  });
}
export function lostWorktree(job: JobState): JobState {
  const state = nextFresh(job.state, "E03_FIXER_FAILED");
  return { ...job, minimumAttempt: state.attempt, state };
}

export async function readAllowance(dir: string): Promise<AllowanceState> {
  const saved = await loadJson(join(dir, "quota.json"));
  if (saved === null) return initialAllowance();
  const record = objectValue(saved);
  if (
    !Array.isArray(record.applied) ||
    ![null, "weekly", "auth"].includes(record.disabled as null) ||
    !record.windows
  )
    throw new Error("Invalid quota state");
  return saved as AllowanceState;
}

function log(
  files: RunFiles,
  event:
    | "fixer.exit"
    | "quota.wait"
    | "quota.resume"
    | "provider.auth_failed"
    | "task.deferred"
    | "heartbeat"
    | "error",
  data: Parameters<RunFiles["store"]["writeArtifact"]>[1],
) {
  return files.store.append({
    actor: "fixer",
    event,
    task_id: files.taskId,
    step: "P6",
    data: objectValue(data) as import("../store/canonical-json.js").JsonObject,
  });
}
async function logLaunch(
  files: RunFiles,
  event: "fixer.exit" | "quota.wait" | "quota.resume" | "provider.auth_failed",
  data: JsonObject & { launch: string },
) {
  const snapshot = await readEvents(join(files.dir, "events.jsonl"));
  if (snapshot.problem) throw new Error("Invalid Fixer event history");
  if (
    snapshot.events.some(
      (row) =>
        row.event === event &&
        row.task_id === files.taskId &&
        row.data.launch === data.launch,
    )
  )
    return;
  await log(files, event, data);
}
async function heartbeat(files: RunFiles, waitingFor: string | null) {
  const disk = await statfs(files.dir);
  const quota = await readAllowance(files.dir);
  await log(files, "heartbeat", {
    waiting_for: waitingFor,
    free_memory_bytes: freemem(),
    free_disk_bytes: disk.bavail * disk.bsize,
    available_cpus: availableParallelism(),
    allowance: quota.windows,
  });
}
const sleepDefault = async (ms: number, signal?: AbortSignal) => {
  await delay(ms, undefined, { signal }).catch((error: unknown) => {
    if (!signal?.aborted) throw error;
  });
};
function clock(files: RunFiles, deps: JobDeps, waitingFor: string | null) {
  const sleep = deps.sleep ?? sleepDefault;
  return {
    now: deps.now,
    sleep: (ms: number) => sleep(ms, deps.signal),
    heartbeat: () =>
      deps.night ? Promise.resolve() : heartbeat(files, waitingFor),
    ...(deps.signal ? { signal: deps.signal } : {}),
  };
}

async function honorWait(
  files: RunFiles,
  job: JobState,
  deps: JobDeps,
): Promise<boolean> {
  const wait = job.state.wait;
  if (!wait) return true;
  const name = launchName(job.state);
  const quota = await readAllowance(files.dir);
  const data = {
    launch: name,
    reason: wait.reason,
    window: "5h",
    guess: wait.reason === "possible-limit",
    reset_ms: wait.resetMs,
    wake_ms: wait.until,
    used_basis_points: quota.windows["5h"].used_basis_points,
    source:
      wait.reason === "possible-limit" ? "guess" : quota.windows["5h"].source,
  };
  const event = wait.reason === "connection" ? "error" : "quota.wait";
  if (event === "error")
    await log(files, event, {
      launch: name,
      reason: "connection_retry",
      wake_ms: wait.until,
    });
  else await logLaunch(files, event, data);
  const deadline = Math.min(wait.until, deps.plannedEnd);
  const resumed = await waitUntil(deadline, clock(files, deps, wait.reason));
  if (!resumed) throw new TaskInterrupted("Fixer interrupted during wait");
  if (deps.now() >= deps.plannedEnd) return false;
  if (event === "quota.wait")
    await logLaunch(files, "quota.resume", {
      ...data,
      minutes_waited: Math.max(
        0,
        Math.floor((deps.now() - wait.from) / 60_000),
      ),
    });
  if (wait.reason === "connection")
    job.activeMs += Math.max(0, deps.now() - wait.from);
  job.state.wait = null;
  await saveJob(files, job);
  return true;
}

async function recordExit(
  files: RunFiles,
  job: JobState,
  receipt: Receipt,
): Promise<void> {
  const name = launchName(job.state);
  const now = Date.parse(receipt.finishedAt);
  const prior = await readAllowance(files.dir);
  const updated = recordAllowance(
    prior,
    `${files.taskId}/${name}`,
    receipt.exit,
    now,
  );
  if (updated !== prior) await files.store.writeArtifact("quota.json", updated);
  await logLaunch(files, "fixer.exit", {
    launch: name,
    exit_code: receipt.exitCode,
    classification: receipt.exit.kind,
    matched_pattern: receipt.exit.pattern,
    requests: receipt.exit.requests,
    had_tool_successes: receipt.exit.hadToolSuccesses,
    fixer_claim: receipt.claim ?? null,
  });
  if (receipt.exit.kind === "auth")
    await logLaunch(files, "provider.auth_failed", {
      launch: name,
      provider: "chatgpt",
    });
  job.activeMs += receipt.activeMs;
  job.state = advanceAttempt(job.state, receipt.exit, now, job.state.resume);
  await saveJob(files, job);
}

async function recover(
  files: RunFiles,
  opts: WorktreeOptions,
  job: JobState,
  deps: JobDeps,
): Promise<boolean> {
  const name = launchName(job.state);
  const intent = await loadJson(taskPath(files, `${name}/intent.json`));
  if (!intent) return false;
  const process = await loadJson(taskPath(files, `${name}/process.json`));
  if (process !== null) {
    if (!isProcessIdentity(process))
      throw new Error("Invalid orphan process identity");
    const outcome = await (deps.stop ?? stopOrphan)(process);
    await log(files, "error", { launch: name, orphan_status: outcome });
  }
  const tree = await openWorktree(opts);
  if (tree) await recoverRawLaunch(files, tree, job.state);
  const start = objectValue(intent).started_ms;
  if (typeof start === "number")
    job.activeMs += Math.min(outerTimeout, Math.max(0, deps.now() - start));
  job.state =
    process === null
      ? nextFresh(job.state, "E03_FIXER_FAILED")
      : recoverAttempt(job.state);
  await saveJob(files, job);
  return true;
}

async function execute(
  files: RunFiles,
  opts: WorktreeOptions,
  job: JobState,
  prompt: Buffer,
  deps: JobDeps,
): Promise<Receipt | null> {
  const tree = job.state.resume
    ? await openWorktree(opts)
    : await prepareWorktree(opts);
  if (!tree) {
    job.state = nextFresh(job.state, "E03_FIXER_FAILED");
    await saveJob(files, job);
    return null;
  }
  const done = new AbortController();
  const signal = deps.signal
    ? AbortSignal.any([done.signal, deps.signal])
    : done.signal;
  const timeoutMs = Math.max(
    1,
    Math.min(
      outerTimeout,
      activeLimit - job.activeMs,
      deps.plannedEnd - deps.now(),
    ),
  );
  const monitor = waitUntil(
    deps.now() + timeoutMs,
    clock(files, { ...deps, signal }, null),
  );
  void monitor.catch(() => done.abort());
  try {
    return await launchAttempt(files, tree, job.state, prompt, {
      ...deps,
      signal,
      timeoutMs,
      timeoutSleep: deps.sleep ?? sleepDefault,
    });
  } finally {
    done.abort();
    await monitor;
  }
}

function preflight(
  state: AllowanceState,
  job: JobState,
  deps: JobDeps,
): Terminal | null {
  if (job.activeMs >= activeLimit) return "E01_FIXER_TIMEOUT";
  if (deps.now() >= deps.plannedEnd) return "E05_QUOTA";
  if (job.state.resume && state.disabled === null) return null;
  const allowed = preflightAllowance(state, deps.config);
  return allowed === "start" ? null : allowed;
}

async function completed(
  files: RunFiles,
  job: JobState,
  deps: JobDeps,
): Promise<FixReceipt> {
  const status = job.state.terminal;
  if (status === null) throw new Error("Fixer did not reach a terminal state");
  if (!deps.night && (status === "E05_QUOTA" || status === "E09_SIGN_IN"))
    await log(files, "task.deferred", { reason: status });
  const receipt = await readReceipt(files, launchName(job.state));
  return {
    status,
    attempt: job.state.attempt,
    finishedAt: receipt?.finishedAt ?? new Date(deps.now()).toISOString(),
    cannotFix: receipt?.cannotFix ?? false,
  };
}

export async function runJob(
  files: RunFiles,
  opts: WorktreeOptions,
  job: JobState,
  prompt: Buffer,
  deps: JobDeps,
): Promise<FixReceipt> {
  while (!job.state.terminal) {
    if (deps.signal?.aborted) throw new TaskInterrupted("Fixer interrupted");
    const existing = await readReceipt(files, launchName(job.state));
    if (existing) {
      await recordExit(files, job, existing);
      continue;
    }
    if (await recover(files, opts, job, deps)) continue;
    job.state.terminal = preflight(await readAllowance(files.dir), job, deps);
    if (job.state.terminal) break;
    if (!(await honorWait(files, job, deps))) {
      job.state.terminal = "E05_QUOTA";
      break;
    }
    if (job.activeMs >= activeLimit) {
      job.state.terminal = "E01_FIXER_TIMEOUT";
      break;
    }
    const receipt = await execute(files, opts, job, prompt, deps);
    if (receipt) await recordExit(files, job, receipt);
  }
  await saveJob(files, job);
  return completed(files, job, deps);
}

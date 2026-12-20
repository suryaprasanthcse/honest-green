import { execFile } from "node:child_process";
import { lstat, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { policy } from "../config/policy.js";
import { loadJson, taskPath, type RunFiles } from "../fixer/files.js";
import { readJob, lostWorktree, saveJob } from "../fixer/job.js";
import { gitLocal } from "../fixer/worktree.js";
import {
  ensureDirectory,
  hasCode,
  syncDirectory,
} from "../store/atomic-write.js";
import { isObject } from "../store/canonical-json.js";
import { isCommitSha } from "../store/evidence-types.js";
import { createSonar, mainSnapshot } from "../tools/sonar-check.js";
import { history } from "./history.js";
import { type NightPlan } from "./plan.js";
import { boundedFetch, readMain } from "./services.js";
import type { TaskServices } from "./task.js";

const exec = promisify(execFile);
export type SourceExec = (
  program: string,
  args: string[],
  options: {
    signal: AbortSignal;
    timeout: number;
    env: Record<string, string>;
  },
) => Promise<unknown>;
const baseFile = "night-base.json";
const retryFile = (files: RunFiles) => `superseded/${files.taskId}.json`;
export async function retryState(files: RunFiles) {
  const saved = await loadJson(join(files.dir, retryFile(files)));
  if (saved === null) return null;
  if (!isObject(saved) || !isCommitSha(saved.base) || saved.attempt !== 2)
    throw new Error("Invalid base-retry intent");
  return { base: saved.base, attempt: saved.attempt };
}
async function analysedMain(
  plan: NightPlan,
  svc: TaskServices,
  signal: AbortSignal,
  fallbackRunDir?: string,
) {
  const fetch = boundedFetch(svc.fetch, signal);
  const main = await readMain(plan.config.fork, fetch);
  const sonar = createSonar(plan.config["project-key"], fetch, svc.sonarToken);
  const analyses = await sonar.analyses();
  if (mainSnapshot(analyses, main.sha)) return main.sha;
  if (
    fallbackRunDir &&
    (await history(fallbackRunDir)).some(
      ({ event }) => event === "merging.stopped",
    )
  )
    return mainSnapshot(analyses)?.revision ?? null;
  return null;
}
export async function baseFor(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  signal: AbortSignal,
) {
  const saved = await loadJson(taskPath(files, baseFile));
  if (saved !== null) {
    if (!isCommitSha(saved)) throw new Error("Invalid pinned task base");
    return saved;
  }
  const base =
    (await retryState(files))?.base ??
    (await analysedMain(plan, svc, signal, files.dir));
  if (base)
    await files.store.writeArtifact(`${files.prefix}/${baseFile}`, base);
  return base;
}
async function contains(clone: string, base: string, git: typeof gitLocal) {
  return (
    (
      await git([
        "-C",
        clone,
        "rev-parse",
        "--verify",
        `${base}^{commit}`,
      ]).catch(() => Buffer.alloc(0))
    )
      .toString()
      .trim() === base
  );
}
export async function sourceFor(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  base: string,
  signal: AbortSignal,
) {
  const config = plan.config;
  const git = svc.fixer?.git ?? gitLocal;
  if (await contains(config.clone, base, git)) return config.clone;
  const privateRepo = join(
    config["sandbox-root"],
    `${files.runId}-${files.taskId}.git`,
  );
  await ensureDirectory(privateRepo);
  if ((await realpath(privateRepo)) !== privateRepo)
    throw new Error("Unsafe task source repository");
  const binary = config.git ?? "/usr/bin/git";
  const invoke = svc.sourceExec ?? exec;
  const options = {
    signal,
    timeout: 60_000,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/dev/null",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https",
    },
  };
  await invoke(
    binary,
    ["init", "--bare", "--template=", "--", privateRepo],
    options,
  );
  if (!(await contains(privateRepo, base, git))) {
    await invoke(
      binary,
      [
        "--git-dir",
        privateRepo,
        "-c",
        "http.followRedirects=false",
        "-c",
        "credential.helper=",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        `https://github.com/${config.fork}.git`,
        `refs/heads/${policy.mainBranch}`,
      ],
      options,
    );
  }
  if (!(await contains(privateRepo, base, git)))
    throw new Error("Pinned base is not available in the fork");
  return privateRepo;
}
export async function pinRetry(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  signal: AbortSignal,
) {
  const job = await readJob(files);
  if (job.state.attempt >= policy.budget.attempts || (await retryState(files)))
    return false;
  const old = await loadJson(taskPath(files, baseFile));
  const base = await analysedMain(plan, svc, signal);
  if (!base || base === old) return false;
  await files.store.writeArtifact(retryFile(files), { base, attempt: 2 });
  return true;
}
export async function applyRetry(
  files: RunFiles,
  cleanup: () => Promise<void>,
) {
  const state = await retryState(files);
  if (!state) return;
  const archive = join(files.dir, "superseded", files.taskId);
  const original = join(files.dir, files.prefix);
  const entry = await lstat(archive).catch((error: unknown) => {
    if (!hasCode(error, "ENOENT")) throw error;
    return null;
  });
  if (entry && (!entry.isDirectory() || (await realpath(archive)) !== archive))
    throw new Error("Unsafe retry archive");
  if (!entry) {
    if (
      (await realpath(original)) !== original ||
      (await realpath(join(files.dir, "superseded"))) !==
        join(files.dir, "superseded")
    )
      throw new Error("Unsafe retry archive");
    await cleanup();
    await rename(original, archive);
    await syncDirectory(join(files.dir, "superseded"));
    await syncDirectory(join(files.dir, "tasks"));
  }
  const job = await readJob(files);
  if (job.minimumAttempt === 1) {
    const old = await readJob({
      ...files,
      prefix: `superseded/${files.taskId}`,
    });
    await saveJob(files, lostWorktree(old));
  }
}

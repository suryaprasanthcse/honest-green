import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ensureDirectory } from "../store/atomic-write.js";
import { isObject } from "../store/canonical-json.js";
import { classifyExit, type FixerExit } from "./classify.js";
import type { AttemptState } from "./attempt.js";
import {
  loadBounded,
  loadJson,
  objectValue,
  rawEvidence,
  taskPath,
  type RunFiles,
} from "./files.js";
import { checkEffectiveConfig, type FixerConfig } from "./provider.js";
import {
  outputLimit,
  outerTimeout,
  tirionArgs,
  type LaunchOptions,
  type ProcessReceipt,
} from "./process.js";
import { superviseTirion } from "./supervisor.js";
import type { OwnedWorktree } from "./worktree.js";

export interface LaunchDeps {
  program: string;
  env: Record<string, string>;
  config: FixerConfig;
  configCommand: (args: string[], cwd: string) => Promise<string>;
  now: () => number;
  execute?: (options: LaunchOptions) => Promise<ProcessReceipt>;
  signal?: AbortSignal;
  timeoutMs?: number;
  timeoutSleep?: LaunchOptions["sleep"];
}
export type Receipt = {
  exit: FixerExit;
  finishedAt: string;
  exitCode: number | null;
  activeMs: number;
  cannotFix: boolean;
  claim: string | null;
};
export const launchName = (state: AttemptState) =>
  `06-fix/attempt-${state.attempt}/launch-${state.launch}`;
export async function readReceipt(
  files: RunFiles,
  name: string,
): Promise<Receipt | null> {
  const value = await loadJson(taskPath(files, `${name}/receipt.json`));
  if (value === null) return null;
  const record = objectValue(value);
  if (
    !isObject(record.exit) ||
    typeof record.exit.kind !== "string" ||
    typeof record.finishedAt !== "string" ||
    !Number.isSafeInteger(record.activeMs) ||
    typeof record.cannotFix !== "boolean"
  )
    throw new Error("Invalid P6 receipt");
  return value as Receipt;
}

function parseRawResult(bytes: Buffer | null): unknown {
  if (!bytes) return undefined;
  try {
    return JSON.parse(bytes.toString());
  } catch {
    return null;
  }
}
function claimText(text: unknown): string | null {
  if (typeof text !== "string" || !text.trimStart().startsWith("CANNOT_FIX:"))
    return null;
  return text
    .trimStart()
    .slice("CANNOT_FIX:".length)
    .split(/\r?\n/u, 1)[0]!
    .trim()
    .slice(0, 500);
}
function cannotFixClaim(result: unknown, stdout: Buffer): string | null {
  if (isObject(result) && typeof result.final_text === "string")
    return claimText(result.final_text);
  for (const line of stdout
    .toString()
    .trimEnd()
    .split("\n")
    .slice(-100)
    .reverse()) {
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value) && value.type === "completed" && isObject(value.data))
        return claimText(value.data.text);
    } catch {
      continue;
    }
  }
  return null;
}

function privateLaunch(tree: OwnedWorktree, state: AttemptState): string {
  return join(
    tree.repository,
    `attempt-${state.attempt}-launch-${state.launch}`,
  );
}
export async function recoverRawLaunch(
  files: RunFiles,
  tree: OwnedWorktree,
  state: AttemptState,
): Promise<void> {
  const dir = privateLaunch(tree, state);
  const name = launchName(state);
  for (const [raw, artifact] of [
    ["stdout", "events.jsonl"],
    ["stderr", "stderr.log"],
    ["result.json", "result.json"],
  ] as const) {
    const bytes = await loadBounded(join(dir, raw), outputLimit);
    if (bytes !== null) await rawEvidence(files, `${name}/${artifact}`, bytes);
  }
}
async function spool(
  directory: string,
  execute: NonNullable<LaunchDeps["execute"]>,
  options: LaunchOptions,
): Promise<ProcessReceipt> {
  const stdout = openSync(join(directory, "stdout"), "wx", 0o600);
  try {
    const stderr = openSync(join(directory, "stderr"), "wx", 0o600);
    try {
      return await execute({
        ...options,
        onOutput: (stream, chunk) => {
          const fd = stream === "stdout" ? stdout : stderr;
          for (let offset = 0; offset < chunk.length;) {
            const written = writeSync(fd, chunk, offset, chunk.length - offset);
            if (written === 0)
              throw new Error("Tirion output spool made no progress");
            offset += written;
          }
        },
      });
    } finally {
      try {
        fsyncSync(stderr);
      } finally {
        closeSync(stderr);
      }
    }
  } finally {
    try {
      fsyncSync(stdout);
    } finally {
      closeSync(stdout);
    }
  }
}

export async function launchAttempt(
  files: RunFiles,
  tree: OwnedWorktree,
  state: AttemptState,
  prompt: Buffer,
  deps: LaunchDeps,
): Promise<Receipt> {
  const name = launchName(state);
  const privateDir = privateLaunch(tree, state);
  await ensureDirectory(privateDir);
  const resultPath = join(privateDir, "result.json");
  await checkEffectiveConfig(deps.config, (args) =>
    deps.configCommand(args, tree.folder),
  );
  const provider = deps.config.providers.chatgpt;
  const session = `hg-${files.runId.slice(-4)}-${files.taskId}-a${state.attempt}`;
  const args = tirionArgs({
    cwd: tree.folder,
    session,
    resume: state.resume,
    resultPath,
    profile: provider.profile,
    model: provider.model,
    effort: provider.effort,
  });
  const intent = {
    session,
    attempt: state.attempt,
    launch: state.launch,
    resume: state.resume,
    argv: [deps.program, ...args],
    started_ms: deps.now(),
  };
  const save = (
    namePart: string,
    value: Parameters<RunFiles["store"]["writeArtifact"]>[1],
  ) => files.store.writeArtifact(`${files.prefix}/${name}/${namePart}`, value);
  await save("intent.json", intent);
  const execute = deps.execute ?? superviseTirion;
  const receipt = await spool(privateDir, execute, {
    program: deps.program,
    cwd: tree.folder,
    args,
    env: deps.env,
    prompt: state.resume ? Buffer.from("continue\n") : prompt,
    timeoutMs: deps.timeoutMs ?? outerTimeout,
    ...(deps.timeoutSleep ? { sleep: deps.timeoutSleep } : {}),
    saveLaunch: (identity) => save("process.json", { ...identity }),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  const finished = deps.now();
  const resultBytes = await loadBounded(resultPath, outputLimit);
  const result = parseRawResult(resultBytes);
  await rawEvidence(files, `${name}/events.jsonl`, receipt.stdout);
  await rawEvidence(files, `${name}/stderr.log`, receipt.stderr);
  if (resultBytes !== null)
    await rawEvidence(files, `${name}/result.json`, resultBytes);
  const exit = classifyExit({
    ...receipt,
    stderr: receipt.stderr.toString(),
    result,
    nowMs: finished,
  });
  const claim =
    exit.kind === "success" ? cannotFixClaim(result, receipt.stdout) : null;
  const saved = {
    exit: { ...exit },
    finishedAt: new Date(finished).toISOString(),
    exitCode: receipt.exitCode,
    activeMs: Math.max(0, finished - intent.started_ms),
    cannotFix: claim !== null,
    claim,
  };
  await save("receipt.json", saved);
  return saved;
}

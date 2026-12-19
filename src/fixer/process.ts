import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hasCode } from "../store/atomic-write.js";
import { policy } from "../config/policy.js";
import {
  readProcessIdentity,
  type ProcessIdentity,
} from "../store/process-identity.js";

export interface TirionCommand {
  cwd: string;
  session: string;
  resume: boolean;
  resultPath: string;
  profile: string;
  model: string;
  effort: string;
}
export function tirionArgs(input: TirionCommand): string[] {
  return [
    "--cd",
    input.cwd,
    "--prompt",
    "-",
    "--session-id",
    input.session,
    ...(input.resume ? ["--resume-existing"] : []),
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--allow-network=deny",
    "--shell-sandbox",
    "required",
    "--no-subagents",
    "--no-memory-auto-save",
    "--build-provider-profile",
    input.profile,
    "--build-base-model",
    input.model,
    "--reasoning-effort",
    input.effort,
    "--max-model-requests",
    String(policy.budget.maxModelRequests),
    "--timeout",
    String(policy.budget.timeoutS),
    "--format",
    "jsonl",
    "--result-file",
    input.resultPath,
  ];
}

type Stop = "deadline" | "shutdown" | "output-cap" | "launch-error";
export interface LaunchOptions {
  program: string;
  cwd: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  prompt: Buffer;
  timeoutMs: number;
  saveLaunch: (identity: ProcessIdentity) => Promise<void>;
  signal?: AbortSignal;
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export interface ProcessReceipt {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  stopped?: Stop;
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error;
  }
}

export async function stopOrphan(
  saved: ProcessIdentity,
  wait: (ms: number) => Promise<void> = (ms) => sleep(ms),
): Promise<"gone" | "different" | "stopped"> {
  const live = await readProcessIdentity(saved.pid);
  if (!live) return "gone";
  if (
    saved.startTicks !== live.startTicks ||
    saved.bootId !== live.bootId ||
    saved.host !== live.host
  )
    return "different";
  const stat = await readFile(`/proc/${live.pid}/stat`, "utf8").catch(
    (error: unknown) => {
      if (hasCode(error, "ENOENT") || hasCode(error, "ESRCH")) return null;
      throw error;
    },
  );
  if (stat === null) return "gone";
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/u);
  if (fields[19] !== saved.startTicks) return "different";
  if (fields[2] !== String(saved.pid) || fields[3] !== String(saved.pid))
    throw new Error("Recorded Tirion is not its process group leader");
  killGroup(saved.pid);
  for (let tries = 0; tries < 200; tries++) {
    const current = await readProcessIdentity(saved.pid);
    if (!current || current.startTicks !== saved.startTicks) return "stopped";
    await wait(10);
  }
  throw new Error("Could not confirm orphan Tirion stopped");
}

export const outputLimit = policy.fixer.outputBytes;
export const outerTimeout =
  policy.budget.timeoutS * 1000 + policy.fixer.timeoutGraceMs;
function capture(
  stream: NodeJS.ReadableStream,
  overflow: () => void,
  spool: (chunk: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  let count = 0;
  stream.on("data", (chunk: Buffer) => {
    const size = Math.min(outputLimit - count, chunk.length);
    if (size > 0) {
      const accepted = chunk.subarray(0, size);
      chunks.push(accepted);
      spool(accepted);
    }
    count += size;
    if (size < chunk.length) overflow();
  });
  return () => Buffer.concat(chunks, count);
}

function supervise(
  child: ChildProcessWithoutNullStreams,
  input: LaunchOptions,
) {
  let stopped: Stop | undefined;
  let exited = false;
  const stop = (reason: Stop) => {
    stopped ??= reason;
    if (child.pid !== undefined) killGroup(child.pid);
    child.stdin.destroy();
  };
  const abort = () => stop("shutdown");
  const spool = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
    try {
      input.onOutput?.(stream, chunk);
    } catch {
      stop("launch-error");
    }
  };
  const stdout = capture(
    child.stdout,
    () => stop("output-cap"),
    spool("stdout"),
  );
  const stderr = capture(
    child.stderr,
    () => stop("output-cap"),
    spool("stderr"),
  );
  child.stdin.on("error", () => undefined);
  child.once("error", () => {
    stopped ??= "launch-error";
  });
  child.once("exit", () => {
    exited = true;
    if (child.pid !== undefined) killGroup(child.pid);
  });
  const timer = new AbortController();
  const wait =
    input.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  void wait(input.timeoutMs, timer.signal).then(
    () => {
      if (!timer.signal.aborted) stop("deadline");
    },
    () => {
      if (!timer.signal.aborted) stop("launch-error");
    },
  );
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const receipt = new Promise<ProcessReceipt>((resolve) => {
    child.once("close", (exitCode, signal) => {
      timer.abort();
      input.signal?.removeEventListener("abort", abort);
      resolve({
        exitCode,
        signal,
        stdout: stdout(),
        stderr: stderr(),
        ...(stopped === undefined ? {} : { stopped }),
      });
    });
  });
  return { stop, receipt, canSend: () => !exited && stopped === undefined };
}

export async function runTirion(input: LaunchOptions): Promise<ProcessReceipt> {
  if (!isAbsolute(input.program))
    throw new Error("Tirion program must be absolute");
  if (input.signal?.aborted)
    return {
      exitCode: null,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stopped: "shutdown",
    };
  const child = spawn(input.program, input.args, {
    cwd: input.cwd,
    env: input.env,
    detached: true,
    stdio: "pipe",
  });
  const run = supervise(child, input);
  try {
    const identity =
      child.pid === undefined ? null : await readProcessIdentity(child.pid);
    if (!identity) throw new Error("Tirion process identity unavailable");
    await input.saveLaunch(identity);
    if (run.canSend()) child.stdin.end(input.prompt);
  } catch {
    run.stop("launch-error");
  }
  return run.receipt;
}

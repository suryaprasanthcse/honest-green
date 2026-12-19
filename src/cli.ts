#!/usr/bin/env node
import { doctor, type DoctorOptions } from "./doctor.js";
import { doctorArgs, nightDoctor } from "./workflow/doctor.js";
import {
  printSecretsScan,
  scanSecrets,
  type ScanOptions,
} from "./secrets-scan.js";
import { fstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { hasCode } from "./store/atomic-write.js";
import { createRunId, intake as pickerIntake } from "./picker/intake.js";
import { loadSecrets } from "./config/secrets.js";
import { fileURLToPath } from "node:url";
import {
  verifyCommand,
  type VerifyCommandDependencies,
} from "./store/verify-command.js";

import { fixOneCommand, type FixOneDeps } from "./fixer/fix-one.js";
import { witnessOneCommand } from "./witness/witness-one.js";
import { gateFuzzCommand } from "./gatekeeper/fuzz.js";
import { runBenchmark } from "./bench/runner.js";
import { reportCommand } from "./report/report.js";

export type CommandRunner = (args: string[]) => number;
export interface DispatchDependencies {
  doctorCommand?: (output: (line: string) => void) => number;
  secretsScanCommand?: (output: (line: string) => void) => number;
  doctorOptions?: DoctorOptions;
  scanOptions?: ScanOptions;
  verifyOptions?: VerifyCommandDependencies;
  fixOneOptions?: FixOneDeps;
}
function stdinIsClosed(): boolean {
  try {
    const input = fstatSync(0);
    return (
      input.isCharacterDevice() && input.rdev === statSync("/dev/null").rdev
    );
  } catch (error) {
    return hasCode(error, "EBADF");
  }
}

async function runIntake(
  args: string[],
  output: (line: string) => void,
): Promise<number> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!flag?.startsWith("--") || index + 1 >= args.length) {
      output(
        "usage: nightshift intake --fork <owner/repo> --project-key <key> [--from <folder>]",
      );
      return 2;
    }
    values.set(flag.slice(2), args[++index]!);
  }
  const fork = values.get("fork");
  const projectKey = values.get("project-key");
  const runId = values.get("run-id") ?? createRunId();
  if (!fork || !projectKey || !/^[^/]+\/[^/]+$/u.test(fork)) {
    output("intake requires --fork <owner/repo> and --project-key <key>");
    return 2;
  }
  try {
    const secrets = loadSecrets(join(process.cwd(), ".env"));
    const result = await pickerIntake({
      fork,
      projectKey,
      runId,
      runDir: values.get("run-dir") ?? `runs/${runId}`,
      ...(values.has("from") ? { from: values.get("from")! } : {}),
      stdinClosed: stdinIsClosed(),
      ...(secrets.SONAR_TOKEN ? { token: secrets.SONAR_TOKEN } : {}),
      knownValues: Object.values(secrets).filter((value): value is string =>
        Boolean(value),
      ),
    });
    output(
      `intake complete: ${result.queue.length} eligible, ${result.rejected.length} rejected`,
    );
    return 0;
  } catch (error) {
    output(error instanceof Error ? error.message : "intake failed");
    return 1;
  }
}

const placeholders = new Set<string>();
const localCommands = new Map<
  string | undefined,
  (
    args: string[],
    output: (line: string) => void,
    deps: DispatchDependencies,
  ) => Promise<number>
>([
  [
    "fix-one",
    (args, output, deps) => fixOneCommand(args, output, deps.fixOneOptions),
  ],
  ["witness-one", (args, output) => witnessOneCommand(args, output)],
  ["gate-fuzz", (args, output) => gateFuzzCommand(args, output)],
  [
    "plug-test",
    async (args, output) =>
      (await import("./workflow/plug.js")).plugCommand(args, output),
  ],
  [
    "run",
    async (args, output) =>
      (await import("./workflow/command.js")).nightCommand("run", args, output),
  ],
  [
    "resume",
    async (args, output) =>
      (await import("./workflow/command.js")).nightCommand(
        "resume",
        args,
        output,
      ),
  ],
  [
    "judge-one",
    async (args, output) => {
      const { judgeOneCommand } = await import("./tools/judge-one.js");
      return judgeOneCommand(args, output);
    },
  ],
  ["bench", (args, output) => runBenchmark(args, output)],
]);
function runDoctor(
  args: string[],
  output: (line: string) => void,
  dependencies: DispatchDependencies,
) {
  const parsed = doctorArgs(args);
  if (!parsed) {
    output("Usage: nightshift doctor [--online] [--config <file>]");
    return 2;
  }
  if (dependencies.doctorCommand) return dependencies.doctorCommand(output);
  if (dependencies.doctorOptions)
    return doctor(dependencies.doctorOptions, output);
  return nightDoctor(parsed, output).catch(() => {
    output("Doctor could not complete the local checks");
    return 1;
  });
}

export function dispatch(
  args: string[],
  output: (line: string) => void = console.log,
  dependencies: DispatchDependencies = {},
): number | Promise<number> {
  const [command, ...rest] = args;
  if (command === "verify-run")
    return verifyCommand(rest, output, dependencies.verifyOptions);
  if (command === "report") return reportCommand(rest, output);
  if (command === "intake") return runIntake(rest, output);
  const local = localCommands.get(command);
  if (local) return local(rest, output, dependencies);
  if (command === "doctor") return runDoctor(rest, output, dependencies);
  if (command === "secrets-scan") {
    return (
      dependencies.secretsScanCommand?.(output) ??
      printSecretsScan(scanSecrets(dependencies.scanOptions), output)
    );
  }
  if (command && placeholders.has(command)) {
    output("not implemented");
    return 2;
  }
  output(
    "Usage: nightshift <doctor|intake|fix-one|witness-one|judge-one|run|resume|verify-run|bench|gate-fuzz|plug-test|secrets-scan|report>",
  );
  return 2;
}
export function main(args = process.argv.slice(2)): number | Promise<number> {
  return dispatch(args);
}
export function isCliEntry(
  argvPath: string | undefined,
  modulePath: string,
): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === modulePath;
  } catch {
    return false;
  }
}
export function runCliEntry(
  argvPath: string | undefined,
  modulePath: string,
  setExitCode: (code: number) => void,
  args: string[] = process.argv.slice(2),
): void {
  if (!isCliEntry(argvPath, modulePath)) return;
  const result = main(args);
  if (typeof result === "number") setExitCode(result);
  else void result.then(setExitCode);
}
runCliEntry(process.argv[1], fileURLToPath(import.meta.url), (code) => {
  process.exitCode = code;
});

#!/usr/bin/env node
import { doctor, type DoctorOptions } from "./doctor.js";
import {
  printSecretsScan,
  scanSecrets,
  type ScanOptions,
} from "./secrets-scan.js";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type CommandRunner = (args: string[]) => number;
export interface DispatchDependencies {
  doctorCommand?: (output: (line: string) => void) => number;
  secretsScanCommand?: (output: (line: string) => void) => number;
  doctorOptions?: DoctorOptions;
  scanOptions?: ScanOptions;
}
const placeholders = new Set([
  "intake",
  "run",
  "resume",
  "verify-run",
  "bench",
  "gate-fuzz",
  "plug-test",
  "report",
]);
export function dispatch(
  args: string[],
  output: (line: string) => void = console.log,
  dependencies: DispatchDependencies = {},
): number {
  const [command] = args;
  if (command === "doctor") {
    return (
      dependencies.doctorCommand?.(output) ??
      doctor(dependencies.doctorOptions, output)
    );
  }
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
    "Usage: nightshift <doctor|intake|run|resume|verify-run|bench|gate-fuzz|plug-test|secrets-scan|report>",
  );
  return 2;
}
export function main(args = process.argv.slice(2)): number {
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
  if (isCliEntry(argvPath, modulePath)) setExitCode(main(args));
}
runCliEntry(process.argv[1], fileURLToPath(import.meta.url), (code) => {
  process.exitCode = code;
});

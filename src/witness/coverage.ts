import { isObject } from "../store/canonical-json.js";
import type { CoverageFacts } from "./checks.js";

const invalid = () => new Error("Malformed or unsupported coverage.py report");
export function projectPath(path: string): boolean {
  return path.split("/").every(
    (part) =>
      Boolean(part) &&
      part !== "." &&
      part !== ".." &&
      [...part].every((char) => {
        const code = char.charCodeAt(0);
        return code >= 32 && code !== 127 && char !== "\\";
      }),
  );
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
function lineList(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    !value.every((line: unknown) => integer(line) && line > 0)
  )
    throw invalid();
  return value as number[];
}
function branchList(value: unknown): [number, number][] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((pair: unknown) => {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !integer(pair[0]) ||
      !integer(pair[1])
    )
      throw invalid();
    return [pair[0], pair[1]];
  });
}
function fileFacts(path: string, file: unknown) {
  if (!projectPath(path) || !isObject(file)) throw invalid();
  return {
    executed: lineList(file.executed_lines),
    missing: lineList(file.missing_lines),
    executedBranches: branchList(file.executed_branches),
    missingBranches: branchList(file.missing_branches),
  };
}
export type CoverageReport = CoverageFacts & {
  files: Record<string, ReturnType<typeof fileFacts>>;
};
export function parseCoverage(data: unknown): CoverageReport {
  if (
    !isObject(data) ||
    !isObject(data.meta) ||
    data.meta.format !== 3 ||
    data.meta.branch_coverage !== true
  )
    throw invalid();
  if (!isObject(data.files) || !isObject(data.totals)) throw invalid();
  const total = data.totals.percent_covered;
  if (
    typeof total !== "number" ||
    !Number.isFinite(total) ||
    total < 0 ||
    total > 100
  )
    throw invalid();
  return {
    percentage: Math.floor(total * 100 + 1e-9),
    percentageText: String(total),
    files: Object.fromEntries(
      Object.entries(data.files).map(([path, file]) => [
        path,
        fileFacts(path, file),
      ]),
    ),
  };
}

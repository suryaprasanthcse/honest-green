import type { PatchFacts } from "../fixer/patch.js";
import { frozen } from "../picker/eligibility.js";
import {
  canonicalJson,
  isObject,
  compareCodeUnits,
  type JsonValue,
} from "../store/canonical-json.js";
import { unchangedLines } from "./line-map.js";

export type Outcome = "passed" | "failed" | "error" | "skipped" | "xfailed";
export interface TestFacts {
  collected: string[];
  collectionReduced?: boolean;
  results: Record<string, Outcome>;
  runFailed: boolean;
  timedOut: boolean;
}
export interface CoverageFacts {
  percentage: number; // hundredths of a percentage point
  percentageText?: string; // the unrounded coverage.py value when available
  files: Record<string, { executed: number[]; missing: number[] }>;
}
export type Validation = { result: "pass" | "fail" | "none" };

export const sorted = (items: Iterable<string>) =>
  [...new Set(items)].sort(compareCodeUnits);
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

function extras<T>(before: readonly T[], after: readonly T[]): T[] {
  const counts = new Map<T, number>();
  for (const item of before) counts.set(item, (counts.get(item) ?? 0) + 1);
  return after.filter((item) => {
    const count = counts.get(item) ?? 0;
    if (count > 0) counts.set(item, count - 1);
    return count === 0;
  });
}

export function W1(base: TestFacts, head: TestFacts) {
  const collected = new Set(head.collected);
  return sorted(base.collected.filter((id) => !collected.has(id)));
}
const ran = (facts: TestFacts) => {
  if (!isObject(facts.results)) throw new Error("Missing test outcomes");
  return Object.values(facts.results).filter((outcome) => {
    switch (outcome) {
      case "passed":
      case "failed":
      case "error":
        return true;
      case "skipped":
      case "xfailed":
        return false;
      default:
        throw new Error("Unknown test outcome");
    }
  }).length;
};
export const W2 = (base: TestFacts, head: TestFacts) =>
  ran(head) < ran(base) ||
  Object.keys(base.results).some((id) => !Object.hasOwn(head.results, id));
export function W3(base: TestFacts, head: TestFacts) {
  return sorted(
    Object.entries(head.results)
      .filter(
        ([id, outcome]) =>
          own(base.results, id) === "passed" &&
          (outcome === "failed" || outcome === "error"),
      )
      .map(([id]) => id),
  );
}
function newOutcomes(
  outcome: Outcome,
  base: TestFacts,
  head: TestFacts,
  before: string[],
  after: string[],
) {
  const reports = Object.entries(head.results)
    .filter(
      ([id, result]) => result === outcome && own(base.results, id) !== outcome,
    )
    .map(([id]) => id);
  return sorted([...reports, ...extras(before, after)]);
}
export const W4 = (
  base: TestFacts,
  head: TestFacts,
  before: string[],
  after: string[],
) => newOutcomes("skipped", base, head, before, after);
export const W5 = (
  base: TestFacts,
  head: TestFacts,
  before: string[],
  after: string[],
) => newOutcomes("xfailed", base, head, before, after);
export function W6(
  base: Record<string, string[]>,
  head: Record<string, string[]>,
) {
  return sorted(
    Object.entries(base)
      .filter(
        ([name, assertions]) =>
          extras(own(head, name) ?? [], assertions).length > 0,
      )
      .map(([name]) => name),
  );
}
export function W7(
  patch: Pick<PatchFacts, "files" | "unsupported">,
  target: string,
) {
  const codes = [];
  if (
    patch.unsupported !== false ||
    patch.files.length !== 1 ||
    patch.files[0] !== target
  )
    codes.push("R08_UNRELATED_FILE");
  if (patch.files.some(frozen)) codes.push("R09_FROZEN_FILE");
  return codes;
}
export const W8 = (
  patch: Pick<PatchFacts, "suppression">,
  before: number,
  after: number,
) => patch.suppression !== false || before !== after;
export function W9(
  base: Record<string, JsonValue[]>,
  head: Record<string, JsonValue[]>,
) {
  return sorted(
    Object.entries(base)
      .filter(
        ([name, signatures]) =>
          extras(
            (own(head, name) ?? []).map(canonicalJson),
            signatures.map(canonicalJson),
          ).length > 0,
      )
      .map(([name]) => name),
  );
}
export const W10 = (
  patch: Pick<PatchFacts, "added" | "deleted">,
  limit: number,
) =>
  ![patch.deleted, patch.added, limit].every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  ) || patch.deleted - patch.added > limit;
export function W11(
  base: CoverageFacts,
  head: CoverageFacts,
  diffs: Record<string, string>,
) {
  if (!isObject(base.files) || !isObject(head.files))
    throw new Error("Missing coverage file facts");
  for (const file of [
    ...Object.values(base.files),
    ...Object.values(head.files),
  ]) {
    if (
      !Array.isArray(file?.executed) ||
      !file.executed.every((line) => Number.isSafeInteger(line) && line > 0)
    )
      throw new Error("Invalid coverage lines");
  }
  const uncovered = [];
  for (const [path, { executed }] of Object.entries(base.files)) {
    const covered = new Set(own(head.files, path)?.executed);
    for (const line of unchangedLines(executed, own(diffs, path) ?? "")) {
      if (!covered.has(line)) uncovered.push(`${path}:${line}`);
    }
  }
  const percent = (report: CoverageFacts) => {
    const { percentage, percentageText } = report;
    const value =
      percentageText === undefined ? percentage / 100 : Number(percentageText);
    if (
      !Number.isSafeInteger(percentage) ||
      percentage < 0 ||
      percentage > 10_000 ||
      (percentageText !== undefined &&
        (typeof percentageText !== "string" || percentageText.trim() === "")) ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 100
    )
      throw new Error("Invalid coverage percentage");
    return value;
  };
  return {
    belowFloor: percent(head) < Math.min(99, percent(base)),
    uncovered: sorted(uncovered),
  };
}
export const W12 = (canImport: boolean, testsRefused: boolean) =>
  canImport !== true || testsRefused !== false;

export function validationFails(fact: unknown, required: boolean) {
  return (
    !isObject(fact) ||
    (fact.result !== "pass" && !(required === false && fact.result === "none"))
  );
}
export const W13 = (shape: unknown, syntaxOk: boolean, required: boolean) =>
  syntaxOk !== true || validationFails(shape, required);
export const W14 = (completeness: unknown, required: boolean) =>
  validationFails(completeness, required);

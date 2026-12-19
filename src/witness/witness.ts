import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import { step, type RunFiles } from "../fixer/files.js";
import type { TaskIr } from "../picker/task-ir.js";
import {
  isObject,
  sha256,
  type JsonObject,
  type JsonValue,
} from "../store/canonical-json.js";
import { measureBase, resultDir, saveReports } from "./baseline.js";
import {
  prepareTrees,
  overlayBaseTests,
  touchesTests,
  type Captured,
  type WitnessTrees,
} from "./checkout.js";
import { sorted } from "./checks.js";
import {
  evaluate,
  minors,
  requiresValidator,
  summarizeTests,
  type PythonMinor,
  type VersionRun,
} from "./evaluate.js";
import type { Runner } from "./runner.js";
import type { PythonEnv } from "./sandbox.js";
import { readAst } from "./source.js";

export type WitnessIr = {
  target: Pick<TaskIr["target"], "file" | "file_sha256" | "literal">;
  issue: Pick<TaskIr["issue"], "uses">;
  rule: Pick<TaskIr["rule"], "key">;
  limits: Pick<TaskIr["limits"], "max_deleted_net">;
};
export interface WitnessInput {
  files: RunFiles;
  ir: WitnessIr;
  patch: Captured;
  diff: Buffer;
  clone: string;
  work: string;
  pythons: Record<PythonMinor, PythonEnv>;
}

interface WitnessDiagnostics {
  measureBase?: typeof measureBase;
  includeOwnTestReasons?: boolean;
  diagnoseUnknownRule?: boolean;
}

type WitnessOutput = JsonObject & { reasons: string[]; schema: "hg.witness/1" };
const factLists = [
  "missing_tests",
  "newly_failing",
  "new_skips",
  "new_xfails",
  "changed_asserts",
  "files_changed",
  "missing_names",
  "uncovered_lines",
  "reasons",
];
function validFlake(value: unknown) {
  return (
    isObject(value) &&
    value.flaky === true &&
    typeof value.test_id === "string" &&
    minors.some((minor) => minor === value.python)
  );
}
function hasFacts(value: Record<string, unknown>) {
  return (
    isObject(value.pythons) &&
    minors.every((minor) =>
      isObject((value.pythons as Record<string, unknown>)[minor]),
    ) &&
    isObject(value.shape) &&
    isObject(value.completeness) &&
    Array.isArray(value.flaky) &&
    value.flaky.every(validFlake) &&
    factLists.every((key) => {
      const items = value[key];
      return (
        Array.isArray(items) &&
        items.every((part: unknown) => typeof part === "string")
      );
    })
  );
}
function decodeOutput(value: JsonValue, patch: Captured): WitnessOutput {
  if (
    !isObject(value) ||
    value.schema !== "hg.witness/1" ||
    !hasFacts(value) ||
    value.base_sha !== patch.base_sha ||
    value.head_sha !== patch.head_sha ||
    value.diff_sha256 !== patch.diff_sha256
  )
    throw new Error("Invalid P8 Witness envelope");
  return value as WitnessOutput;
}

async function sourceReports(trees: WitnessTrees, ir: WitnessIr) {
  const target = ir.target.file;
  const paths = sorted([
    target,
    ...trees.facts.files.filter((path) => path.endsWith(".py")),
  ]);
  const entries = await Promise.all(
    paths.map(async (path) => {
      const base = await trees.source("base", path);
      const head = await trees.source("head", path);
      if (path === target && (!base || sha256(base) !== ir.target.file_sha256))
        throw new Error("Base source does not match the P4 target hash");
      if ((base && !isUtf8(base)) || (head && !isUtf8(head)))
        throw new Error("Witness source is not UTF-8");
      const report = await readAst(
        base?.toString() ?? "",
        head?.toString() ?? "",
        path === target ? ir.rule.key : null,
        ir.target.literal,
        ir.issue.uses,
      );
      if (report.base.syntax_ok !== true)
        throw new Error("Baseline source does not parse; no Witness verdict");
      return [path, report] as const;
    }),
  );
  return Object.fromEntries(entries);
}

async function executeWitness(
  input: WitnessInput,
  runner: Runner,
  scratch: string,
  fingerprints: Record<PythonMinor, JsonValue>,
  diagnostics: WitnessDiagnostics,
) {
  const { files, ir, patch } = input;
  const trees = await prepareTrees(scratch, input.clone, patch, input.diff);
  const sources = await sourceReports(trees, ir);
  const touchedTests = trees.facts.files.some(touchesTests);
  const before = join(scratch, "base-template");
  const after = join(scratch, "head-template");
  await trees.checkout("base", before);
  await trees.checkout("head", after);
  const baselines = {} as Record<PythonMinor, VersionRun["base"]>;
  for (const minor of minors) {
    baselines[minor] = await (diagnostics.measureBase ?? measureBase)(
      files,
      patch.base_sha,
      minor,
      fingerprints[minor],
      () =>
        testCopy(runner, input.pythons[minor], scratch, before, minor, "base"),
    );
  }
  const oldestImport = await runOldestImport(
    input,
    runner,
    scratch,
    before,
    after,
  );
  const runs = {} as Record<PythonMinor, VersionRun>;
  const ownTests: Partial<
    Record<PythonMinor, ReturnType<typeof summarizeTests>>
  > = {};
  let ownCollectionReduced = false;
  const diagnosticRuns: Partial<Record<PythonMinor, VersionRun["head"]>> = {};
  for (const minor of minors) {
    const base = baselines[minor];
    const head = await testCopy(
      runner,
      input.pythons[minor],
      scratch,
      after,
      minor,
      "head",
      before,
    );
    runs[minor] = { base, head };
    const path = `${files.prefix}/08-witness/${minor}`;
    await saveReports(files, `${path}/base`, base);
    await saveReports(files, `${path}/head`, head);
    if (touchedTests) {
      const own = await testCopy(
        runner,
        input.pythons[minor],
        scratch,
        after,
        minor,
        "head-own-tests",
      );
      await saveReports(files, `${path}/head-own-tests`, own);
      ownTests[minor] = summarizeTests(own);
      ownCollectionReduced ||= own.tests.collectionReduced === true;
      if (diagnostics.includeOwnTestReasons) diagnosticRuns[minor] = own;
    }
  }
  const diffs = Object.fromEntries(
    await Promise.all(
      trees.facts.files.map(
        async (path) => [path, await trees.diffFor(path)] as const,
      ),
    ),
  );
  return {
    schema: "hg.witness/1" as const,
    ...patch,
    ...(touchedTests ? { head_own_tests: ownTests } : {}),
    ...evaluate({
      versions: runs,
      oldestImport,
      patch: trees.facts,
      target: ir.target.file,
      rule: ir.rule.key,
      netLimit: ir.limits.max_deleted_net,
      sources,
      diffs,
      diagnosticRuns,
      ownCollectionReduced,
      diagnoseUnknownRule: diagnostics.diagnoseUnknownRule ?? false,
    }),
  };
}

async function testCopy(
  runner: Runner,
  python: PythonEnv,
  scratch: string,
  template: string,
  minor: PythonMinor,
  kind: "base" | "head" | "head-own-tests",
  overlay?: string,
) {
  const folder = join(scratch, `${minor}-${kind}`);
  const out = resultDir(scratch, minor, kind);
  await cp(template, folder, { recursive: true });
  if (overlay) await overlayBaseTests(overlay, folder);
  await mkdir(out, { mode: 0o700 });
  return runner.tests(python, folder, out, kind);
}

async function runOldestImport(
  input: WitnessInput,
  runner: Runner,
  scratch: string,
  before: string,
  after: string,
) {
  const folder = join(scratch, "oldest-import");
  const out = join(scratch, "oldest-import-output");
  await cp(after, folder, { recursive: true });
  await overlayBaseTests(before, folder);
  await mkdir(out, { mode: 0o700 });
  return runner.canImport(input.pythons["3.8"], folder, out);
}

export async function runWitness(
  input: WitnessInput,
  runner: Runner,
  diagnostics: WitnessDiagnostics = {},
) {
  requiresValidator(input.ir.rule.key, diagnostics.diagnoseUnknownRule);
  if (sha256(input.diff) !== input.patch.diff_sha256)
    throw new Error("Saved patch does not match P7 hash");
  const scratch = await mkdtemp(join(input.work, "witness-"));
  try {
    const probe = join(scratch, "probe");
    const probeOut = join(scratch, "probe-output");
    await mkdir(probe);
    await mkdir(probeOut);
    const fingerprints = {} as Record<PythonMinor, JsonValue>;
    for (const minor of minors)
      fingerprints[minor] = await runner.fingerprint(
        input.pythons[minor],
        probe,
        probeOut,
        minor,
      );
    return await step(
      input.files,
      "P8",
      "08-witness.json",
      {
        patch: { ...input.patch },
        ir: { ...input.ir },
        fingerprints,
        factsVersion: diagnostics.includeOwnTestReasons ? 5 : 4,
      } as unknown as JsonObject,
      (value) => decodeOutput(value, input.patch),
      async () =>
        (await executeWitness(
          input,
          runner,
          scratch,
          fingerprints,
          diagnostics,
        )) as unknown as WitnessOutput,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

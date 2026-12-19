import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { loadBounded } from "../fixer/files.js";
import { hasCode } from "../store/atomic-write.js";
import { isObject, type JsonValue } from "../store/canonical-json.js";
import { type TestFacts, sorted } from "./checks.js";
import { parseCoverage, type CoverageReport } from "./coverage.js";
import {
  junitEvidence,
  parseCollection,
  parseJUnit,
  pytestKey,
  testKey,
  type CollectionKind,
  type TestCase,
} from "./junit.js";
import {
  outputMount,
  SandboxSetupError,
  type PythonEnv,
  type SandboxExec,
  type SandboxResult,
} from "./sandbox.js";
export { sandboxArgs } from "./sandbox.js";
export type { SandboxExec } from "./sandbox.js";

export interface Measured {
  tests: TestFacts;
  coverage: CoverageReport | null;
  junit: string | null;
  flaky: string[];
}
const pytest = [
  "-m",
  "pytest",
  "-o",
  "addopts=",
  "-p",
  "no:cacheprovider",
  "-q",
];
const maxReport = 24_000_000;
const probe = `import sys, json, importlib.metadata as m
print(json.dumps({'version': sys.version, 'minor': '%d.%d' % sys.version_info[:2], 'packages': sorted((d.metadata['Name'], d.version) for d in m.distributions() if d.metadata['Name'])}))`;

function checkSandbox(result: SandboxResult) {
  if (!result.ready)
    throw new SandboxSetupError(
      `Witness sandbox setup failed; no unconfined run was attempted${result.stderr ? `: ${result.stderr.slice(-500)}` : ""}`,
    );
  return result;
}
function missing(tests: TestFacts): Measured {
  return { tests, coverage: null, junit: null, flaky: [] };
}
async function xmlFile(out: string, file: string) {
  const xml = await loadBounded(join(out, file), maxReport);
  return xml === null ? null : parseJUnit(xml.toString("utf8"));
}
const failed = (item: TestCase) =>
  item.outcome === "failed" || item.outcome === "error";

async function retryFailures(
  run: (args: string[]) => Promise<SandboxResult>,
  out: string,
  ids: string[],
  cases: TestCase[],
) {
  const byKey = new Map<string, string[]>();
  for (const id of ids) {
    const key = pytestKey(id);
    byKey.set(key, [...(byKey.get(key) ?? []), id]);
  }
  const flaky = [];
  for (const item of cases.filter(failed)) {
    const key = testKey(item);
    const matches = byKey.get(key);
    if (matches?.length !== 1) continue;
    await unlink(join(out, "retry.xml")).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
    const result = await run([
      ...pytest,
      `--junitxml=${outputMount}/retry.xml`,
      "--",
      matches[0]!,
    ]);
    if (result.timeout || result.code !== 0) continue;
    const report = await xmlFile(out, "retry.xml");
    if (
      report?.length === 1 &&
      testKey(report[0]!) === key &&
      report[0]!.outcome === "passed"
    )
      flaky.push(key);
  }
  return sorted(flaky);
}

function validateReducedCollection(tests: TestFacts) {
  if (!tests.collectionReduced) return;
  const keys = new Set(tests.collected.map(pytestKey));
  if (
    keys.size !== tests.collected.length ||
    keys.size !== Object.keys(tests.results).length ||
    [...keys].some((key) => !Object.hasOwn(tests.results, key))
  )
    throw new Error("pytest JUnit does not match listed collection IDs");
}

async function measure(
  run: (args: string[]) => Promise<SandboxResult>,
  out: string,
  kind: CollectionKind,
): Promise<Measured> {
  const collect = await run([...pytest, "--collect-only"]);
  const tests: TestFacts = {
    collected: [],
    results: {},
    runFailed: true,
    timedOut: collect.timeout,
  };
  if (collect.timeout || (collect.code !== 0 && collect.code !== 5))
    return missing(tests);
  const { ids, reduced } = parseCollection(collect.stdout, kind);
  tests.collected = ids;
  if (reduced) tests.collectionReduced = true;
  const result = await run([
    ...pytest,
    "-rA",
    `--junitxml=${outputMount}/junit.xml`,
    "--cov=arrow",
    "--cov-branch",
    `--cov-report=json:${outputMount}/coverage.json`,
  ]);
  tests.timedOut = result.timeout;
  if (result.timeout) return missing(tests);
  const cases = await xmlFile(out, "junit.xml");
  if (!cases) {
    if (result.code === 0)
      throw new Error("pytest returned success without JUnit");
    return missing(tests);
  }
  tests.results = Object.fromEntries(
    cases.map((item) => [testKey(item), item.outcome]),
  );
  validateReducedCollection(tests);
  tests.runFailed = result.code !== 0 || cases.some(failed);
  const json = await loadBounded(join(out, "coverage.json"), maxReport);
  if (!json && !tests.runFailed)
    throw new Error("pytest returned success without coverage");
  return {
    tests,
    coverage: json ? parseCoverage(JSON.parse(json.toString("utf8"))) : null,
    junit: junitEvidence(cases),
    flaky:
      kind !== "base"
        ? await retryFailures(run, out, tests.collected, cases)
        : [],
  };
}

export function createRunner(execute: SandboxExec) {
  const run = async (
    python: PythonEnv,
    folder: string,
    out: string,
    args: string[],
  ) => checkSandbox(await execute(python, folder, out, args));
  return {
    tests: (
      python: PythonEnv,
      folder: string,
      out: string,
      kind: CollectionKind = "head",
    ) => measure((args) => run(python, folder, out, args), out, kind),
    async fingerprint(
      python: PythonEnv,
      folder: string,
      out: string,
      minor: string,
    ): Promise<JsonValue> {
      const result = await run(python, folder, out, ["-c", probe]);
      if (result.code !== 0 || result.timeout)
        throw new Error(
          `Witness Python environment probe failed${result.stderr ? `: ${result.stderr.slice(-500)}` : ""}`,
        );
      const info: unknown = JSON.parse(result.stdout);
      if (
        !isObject(info) ||
        info.minor !== minor ||
        typeof info.version !== "string" ||
        !Array.isArray(info.packages)
      )
        throw new Error(
          "Witness Python version does not match the requested version",
        );
      return { version: info.version, packages: info.packages as JsonValue[] };
    },
    async canImport(python: PythonEnv, folder: string, out: string) {
      const result = await run(python, folder, out, ["-c", "import arrow"]);
      return !result.timeout && result.code === 0;
    },
  };
}
export type Runner = ReturnType<typeof createRunner>;

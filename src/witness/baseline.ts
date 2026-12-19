import { join } from "node:path";
import { loadBounded, type RunFiles } from "../fixer/files.js";
import {
  canonicalJson,
  isObject,
  sha256,
  type JsonValue,
} from "../store/canonical-json.js";
import { artifactPath } from "../store/run-paths.js";
import type { Measured } from "./runner.js";
import { parseCoverage, type CoverageReport } from "./coverage.js";
import { parseJUnit, testKey } from "./junit.js";

const junitFile = "junit.xml";
const coverageFile = "coverage.json";
const cacheFile = "facts.json";
const maxReport = 24_000_000;

function coverageDocument(report: CoverageReport) {
  return {
    meta: { format: 3, branch_coverage: true },
    totals: {
      percent_covered:
        report.percentageText === undefined
          ? report.percentage / 100
          : Number(report.percentageText),
    },
    files: Object.fromEntries(
      Object.entries(report.files).map(([path, lines]) => [
        path,
        {
          executed_lines: lines.executed,
          missing_lines: lines.missing,
          executed_branches: lines.executedBranches,
          missing_branches: lines.missingBranches,
        },
      ]),
    ),
  };
}

export async function saveReports(
  files: RunFiles,
  path: string,
  measured: Measured,
) {
  const hashes: Record<string, string> = {};
  const reports: [string, string | null][] = [
    [junitFile, measured.junit],
    [
      coverageFile,
      measured.coverage === null
        ? null
        : `${JSON.stringify(coverageDocument(measured.coverage))}\n`,
    ],
  ];
  for (const [name, report] of reports) {
    if (report === null) continue;
    const bytes = Buffer.from(report);
    await files.store.writeRawArtifact(`${path}/${name}`, bytes);
    hashes[name] = sha256(bytes);
  }
  return hashes;
}

function validateBase(measured: Measured, minor: string) {
  const { tests, junit, coverage } = measured;
  if (
    tests.runFailed ||
    tests.timedOut ||
    !junit ||
    !coverage ||
    tests.collected.length === 0
  )
    throw new Error(
      `Baseline tests failed or produced no reports on Python ${minor}; no Witness verdict`,
    );
}

async function readReport(
  files: RunFiles,
  path: string,
  name: string,
  expected: unknown,
) {
  const raw = await loadBounded(
    artifactPath(files.dir, `${path}/${name}`),
    maxReport,
  );
  if (!raw || sha256(raw) !== expected)
    throw new Error("Cached baseline evidence is missing or changed");
  return raw.toString();
}

async function readCached(
  files: RunFiles,
  path: string,
): Promise<Measured | null> {
  try {
    const raw = await loadBounded(
      artifactPath(files.dir, `${path}/${cacheFile}`),
      maxReport,
    );
    if (!raw) return null;
    const saved: unknown = JSON.parse(raw.toString());
    if (
      !isObject(saved) ||
      !isObject(saved.hashes) ||
      !Array.isArray(saved.collected) ||
      !saved.collected.every((id: unknown) => typeof id === "string")
    )
      return null;
    const junit = await readReport(
      files,
      path,
      junitFile,
      saved.hashes[junitFile],
    );
    const report = await readReport(
      files,
      path,
      coverageFile,
      saved.hashes[coverageFile],
    );
    const coverage = parseCoverage(JSON.parse(report));
    const cases = parseJUnit(junit);
    if (
      cases.some(
        (item) => item.outcome === "failed" || item.outcome === "error",
      )
    )
      return null;
    const results = Object.fromEntries(
      cases.map((item) => [testKey(item), item.outcome]),
    );
    return {
      tests: {
        collected: saved.collected as string[],
        results,
        runFailed: false,
        timedOut: false,
      },
      junit,
      coverage,
      flaky: [],
    };
  } catch {
    return null;
  }
}

export async function measureBase(
  files: RunFiles,
  sha: string,
  minor: string,
  fingerprint: JsonValue,
  run: () => Promise<Measured>,
) {
  const hash = sha256(canonicalJson({ schema: "hg.baseline/2", fingerprint }));
  const path = `baseline/${sha}/${minor}/${hash}`;
  const cached = await readCached(files, path);
  if (cached) {
    validateBase(cached, minor);
    return cached;
  }
  const measured = await run();
  validateBase(measured, minor);
  const hashes = await saveReports(files, path, measured);
  await files.store.writeArtifact(`${path}/${cacheFile}`, {
    collected: measured.tests.collected,
    hashes,
  });
  return measured;
}

export const resultDir = (root: string, minor: string, kind: string) =>
  join(root, `${minor}-${kind}-output`);

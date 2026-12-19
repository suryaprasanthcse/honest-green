import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { atomicWrite } from "../store/atomic-write.js";
import { runIdPattern } from "../store/keys.js";
import { createVerifyEvidence } from "../store/verify-command.js";
import { collectFacts } from "./facts.js";
import { renderReport } from "./render.js";
import type { ReportVerificationOptions } from "./facts.js";

export { renderReport } from "./render.js";
export type { ReportFacts } from "./facts.js";

export async function writeReport(
  runDir: string,
  runId = basename(runDir),
  options: ReportVerificationOptions = {},
) {
  if (!(await stat(runDir)).isDirectory())
    throw new Error("Expected a run directory");
  let facts;
  if (options.offline === false && !options.evidence) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const boundedFetch: typeof fetch = (input, init = {}) =>
      fetch(input, {
        ...init,
        signal: init.signal
          ? AbortSignal.any([init.signal, controller.signal])
          : controller.signal,
      });
    try {
      facts = await collectFacts(runDir, runId, {
        ...options,
        evidence: createVerifyEvidence(
          options.cwd ?? process.cwd(),
          boundedFetch,
        ),
      });
    } finally {
      clearTimeout(timer);
    }
  } else {
    facts = await collectFacts(runDir, runId, options);
  }
  await atomicWrite(
    join(runDir, "report.facts.json"),
    Buffer.from(`${JSON.stringify(facts, null, 2)}\n`),
  );
  await atomicWrite(
    join(runDir, "report.md"),
    Buffer.from(renderReport(facts)),
  );
  return { facts, finished: facts.finished, brokenLog: facts.brokenLog };
}

const usage =
  "Usage: nightshift report <run_id> [--runs-root <dir>] [--offline]";
function parse([runId, ...flags]: string[]) {
  if (!runId || !runIdPattern.test(runId)) return null;
  let root = "runs";
  let offline = false;
  const seen = new Set<string>();
  while (flags.length) {
    const flag = flags.shift()!;
    if (seen.has(flag)) return null;
    seen.add(flag);
    if (flag === "--offline") {
      offline = true;
      continue;
    }
    if (flag !== "--runs-root") return null;
    const dir = flags.shift();
    if (!dir || dir.startsWith("--")) return null;
    root = dir;
  }
  return { runId, root, offline };
}

export async function reportCommand(
  args: string[],
  output: (line: string) => void,
  cwd = process.cwd(),
  dependencies: Pick<ReportVerificationOptions, "evidence"> = {},
) {
  const options = parse(args);
  if (!options) {
    output(usage);
    return 2;
  }
  const dir = resolve(cwd, options.root, options.runId);
  try {
    const result = await writeReport(dir, options.runId, {
      offline: options.offline,
      cwd,
      ...dependencies,
    });
    output(`report.facts.json: ${join(dir, "report.facts.json")}`);
    output(`report.md: ${join(dir, "report.md")}`);
    return result.finished && !result.brokenLog ? 0 : 1;
  } catch {
    output(
      `Could not write the morning report for ${options.runId}; inspect saved run evidence.`,
    );
    return 1;
  }
}

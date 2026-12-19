import { join, resolve } from "node:path";
import { loadSecrets } from "../config/secrets.js";
import { runIdPattern } from "./keys.js";
import { createRemoteEvidence } from "./remote-evidence.js";
import {
  verifyRun,
  type VerificationEvidence,
  type VerifyOptions,
} from "./verify.js";

const usage =
  "Usage: nightshift verify-run <run_id> [--min-hours N] [--max-gap-min N] [--runs-root <dir>] [--offline]";
export interface VerifyCommandDependencies {
  cwd?: string;
  evidence?: VerificationEvidence;
  verify?: typeof verifyRun;
}

type Args = Pick<
  VerifyOptions,
  "runId" | "minHours" | "maxGapMin" | "offline"
> & { runsRoot?: string };
function parse([runId, ...flags]: string[]): Args | undefined {
  if (!runId || !runIdPattern.test(runId)) return;
  const result: Args = { runId };
  const seen = new Set<string>();
  while (flags.length) {
    const flag = flags.shift()!;
    if (seen.has(flag)) return;
    seen.add(flag);
    if (flag === "--offline") {
      result.offline = true;
      continue;
    }
    if (flag === "--runs-root") {
      const root = flags.shift();
      if (!root || root.startsWith("--")) return;
      result.runsRoot = root;
      continue;
    }
    const arg = flags.shift();
    if (!arg || !/^\d+(?:\.\d+)?$/u.test(arg) || !Number.isFinite(Number(arg)))
      return;
    if (flag === "--min-hours") result.minHours = Number(arg);
    else if (flag === "--max-gap-min") result.maxGapMin = Number(arg);
    else return;
  }
  return result;
}

export function createVerifyEvidence(
  cwd: string,
  fetcher: typeof fetch = globalThis.fetch,
): VerificationEvidence {
  const { SONAR_TOKEN } = loadSecrets(join(cwd, ".env"));
  return createRemoteEvidence({
    fetch: fetcher,
    ...(SONAR_TOKEN ? { sonarToken: SONAR_TOKEN } : {}),
  });
}

export async function verifyCommand(
  args: string[],
  output: (line: string) => void,
  dependencies: VerifyCommandDependencies = {},
): Promise<number> {
  const options = parse(args);
  if (options === undefined) {
    output(usage);
    return 2;
  }
  const cwd = dependencies.cwd ?? process.cwd();
  try {
    const results = await (dependencies.verify ?? verifyRun)({
      ...options,
      runDir: resolve(cwd, options.runsRoot ?? "runs", options.runId),
      warning: output,
      ...(options.offline
        ? {}
        : { evidence: dependencies.evidence ?? createVerifyEvidence(cwd) }),
    });
    for (const result of results)
      output(`${result.id} ${result.status} — ${result.detail}`);
    return results.some(({ status }) => status === "FAIL") ? 1 : 0;
  } catch {
    for (let id = 1; id <= 9; id += 1) {
      const skipped = options.offline && id >= 8;
      output(
        `V${id} ${skipped ? "SKIPPED — offline" : "FAIL — could not read run evidence"}`,
      );
    }
    return 1;
  }
}

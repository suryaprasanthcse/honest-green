import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EarlierVerdict } from "./types.js";

type Verdict = Partial<EarlierVerdict>;
type Ir = {
  output?: {
    issue?: { issue_key?: string };
    versions?: { policy_sha256?: string; prompt?: string };
  };
};
async function directories(parent: string): Promise<string[]> {
  try {
    return (await readdir(parent, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name));
  } catch {
    return [];
  }
}
async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}
async function taskVerdict(task: string): Promise<EarlierVerdict | undefined> {
  const value = await readJson<Verdict & { output?: Verdict }>(
    join(task, "14-verdict.json"),
  );
  if (!value) return undefined;
  const verdict = value.output?.verdict ?? value.verdict;
  if (typeof verdict !== "string" || !verdict) return undefined;
  const ir = await readJson<Ir>(join(task, "04-ir.json"));
  return normalizeVerdict(value, value.output ?? {}, ir?.output, verdict);
}

function normalizeVerdict(
  value: Verdict,
  payload: Verdict,
  ir: Ir["output"],
  verdict: string,
): EarlierVerdict | undefined {
  const issue_key =
    payload.issue_key ?? ir?.issue?.issue_key ?? value.issue_key;
  if (typeof issue_key !== "string" || !issue_key) return undefined;
  return {
    issue_key,
    verdict,
    ...versions({ ...value, ...payload }, ir?.versions),
  };
}
function versions(value: Verdict, ir: NonNullable<Ir["output"]>["versions"]) {
  const policyVersion = value.policy_version ?? ir?.policy_sha256;
  const promptVersion = value.prompt_version ?? ir?.prompt;
  return {
    ...(policyVersion ? { policy_version: policyVersion } : {}),
    ...(promptVersion ? { prompt_version: promptVersion } : {}),
  };
}
export async function collectEarlierVerdicts(
  runDir: string,
): Promise<EarlierVerdict[]> {
  const verdicts: EarlierVerdict[] = [];
  const current = resolve(runDir);
  for (const dir of await directories(resolve(current, ".."))) {
    if (dir === current) continue;
    for (const task of await directories(join(dir, "tasks"))) {
      const verdict = await taskVerdict(task);
      if (verdict) verdicts.push(verdict);
    }
  }
  return verdicts;
}

import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { policy, policySha256 } from "../config/policy.js";
import { loadJson } from "../fixer/files.js";
import { affordableTasks } from "../fixer/allowance.js";
import { validateHome } from "../fixer/provider.js";
import { inside } from "../fixer/worktree.js";
import {
  atomicWrite,
  ensureDirectory,
  hasCode,
  syncDirectory,
} from "../store/atomic-write.js";
import { canonicalJson, isObject } from "../store/canonical-json.js";
import { readEvents } from "../store/events.js";
import { runIdPattern } from "../store/keys.js";
import {
  type NightConfig,
  type RunOptions,
  UsageError,
  validateConfig,
} from "./options.js";

const planFile = "night-plan.json";
export type NightPlan = RunOptions & {
  id: string;
  startedMs: number;
  policySha: string;
  identity: { name: string; email: string };
  fixerSha: string;
};
export const planEnd = (plan: NightPlan) => plan.startedMs + plan.durationMs;
export function cadence(plan: NightPlan) {
  const cap = Math.max(
    1,
    Math.min(plan.maxTasks, affordableTasks(plan.weekly)),
  );
  return Math.ceil(plan.durationMs / cap);
}
export const planDir = (plan: NightPlan) =>
  join(plan.config["runs-root"], plan.id);

function noOverlap(paths: string[]) {
  for (const [i, path] of paths.entries()) {
    if (paths.some((other, j) => i !== j && inside(path, other)))
      throw new UsageError(
        "Night clone, homes, and output roots must be separate",
      );
  }
}
async function nearestReal(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(
      await nearestReal(parent),
      path.slice(parent === "/" ? 1 : parent.length + 1),
    );
  }
}
export async function safeConfig(input: NightConfig) {
  const config = {
    ...input,
    clone: await realpath(input.clone),
    "tirion-home": await validateHome(input["tirion-home"]),
  };
  const roots = ["runs-root", "work-root", "sandbox-root"] as const;
  for (const key of roots) {
    if ((await nearestReal(config[key])) !== config[key])
      throw new UsageError("Output roots may not use symlink paths");
  }
  const work = [config["work-root"], config["sandbox-root"]];
  const protectedPaths = [
    config.clone,
    config["tirion-home"],
    config["runs-root"],
  ];
  noOverlap([...protectedPaths, ...work]);
  const cwd = await realpath(resolve(process.cwd()));
  for (const root of work) {
    if (inside(cwd, root) || inside(root, cwd))
      throw new UsageError("Work roots may not overlap the agent checkout");
  }
  if (config.from)
    noOverlap([...protectedPaths, ...work, await realpath(config.from)]);
  for (const key of roots) {
    await ensureDirectory(config[key]);
    if ((await realpath(config[key])) !== config[key])
      throw new UsageError("Unsafe output root");
  }
  return config;
}
export async function savePlan(plan: NightPlan) {
  const dir = planDir(plan);
  await mkdir(dir, { mode: 0o700 });
  await syncDirectory(dirname(dir));
  await atomicWrite(
    join(dir, planFile),
    Buffer.from(`${canonicalJson(plan)}\n`),
  );
}
function validLimits(value: Record<string, unknown>) {
  const check = (input: unknown, min: number, max: number) =>
    typeof input === "number" &&
    Number.isSafeInteger(input) &&
    input >= min &&
    input <= max;
  return (
    check(value.durationMs, 1, 86_400_000) &&
    check(value.startedMs, 0, 8_000_000_000_000_000) &&
    check(value.maxTasks, 1, 10_000) &&
    check(value.fiveHour, 0, 10_000) &&
    check(value.weekly, 0, 10_000)
  );
}
function validPlan(value: Record<string, unknown>, id: string) {
  return (
    value.id === id &&
    value.policySha === policySha256 &&
    (value.mode === "watch" || value.mode === "merge") &&
    (value.onlyRule === null ||
      (typeof value.onlyRule === "string" &&
        Object.hasOwn(policy.allowlist, value.onlyRule))) &&
    isObject(value.identity) &&
    typeof value.identity.name === "string" &&
    typeof value.identity.email === "string" &&
    typeof value.fixerSha === "string" &&
    validLimits(value)
  );
}
async function candidate(root: string, id: string) {
  const dir = join(root, id);
  if ((await realpath(dir)) !== dir)
    throw new UsageError("Unsafe run directory");
  const value = await loadJson(join(dir, planFile));
  if (value === null) return null;
  const { events, problem } = await readEvents(join(dir, "events.jsonl"));
  if (problem) throw new UsageError("Run event history is corrupt");
  if (events.some(({ event }) => event === "run.end")) return null;
  if (!isObject(value) || !validPlan(value, id))
    throw new UsageError("Invalid or incompatible pinned night plan");
  const config = validateConfig(value.config);
  if (config["runs-root"] !== root)
    throw new UsageError("Run moved from its pinned root");
  return { ...value, config } as NightPlan;
}
export async function findPlan(input: {
  root: string;
  id?: string | undefined;
}) {
  const { root, id } = input;
  const directories = await readdir(root, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    },
  );
  const pending = [];
  for (const entry of directories) {
    if (
      !entry.isDirectory() ||
      !runIdPattern.test(entry.name) ||
      (id && id !== entry.name)
    )
      continue;
    if (!(await lstat(join(root, entry.name))).isDirectory()) continue;
    const plan = await candidate(root, entry.name);
    if (plan) pending.push(plan);
  }
  if (pending.length !== 1)
    throw new UsageError(
      `Expected one unfinished night; found ${pending.length}`,
    );
  return pending[0]!;
}

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { policy } from "../config/policy.js";
import { forkTarget } from "../tools/github.js";
import { strictJson } from "../gatekeeper/strict-json.js";
import { isObject } from "../store/canonical-json.js";
import { runIdPattern } from "../store/keys.js";
import type { RestartSource } from "../store/event-types.js";

export const killSwitch = "HONEST_GREEN_KILL_AT";
export const runUsage =
  "Usage: nightshift run --mode watch|merge --hours <h> --max-tasks <n> --left-5h <n> --left-week <n> --confirm-no-credits [--only-rule <key>] [--config <file>]";
export const resumeUsage =
  "Usage: nightshift resume [<run_id>] [--config <file>] [--runs-root <path>] [--restart-source supervise.sh]";
const configFile = new URL("../../config/night.json", import.meta.url);
const pathKeys = [
  "runs-root",
  "clone",
  "work-root",
  "sandbox-root",
  "tirion-home",
  "python38",
  "python313",
] as const;
const required = [...pathKeys, "fork", "project-key"] as const;
const optional = ["from", "gh", "git"] as const;
const settings = [...required, ...optional];
const runFlags = [
  "mode",
  "hours",
  "max-tasks",
  "left-5h",
  "left-week",
  "only-rule",
  "config",
  ...settings,
];
const resumeFlags = ["config", "runs-root", "restart-source"];
export type NightConfig = Record<(typeof required)[number], string> &
  Partial<Record<(typeof optional)[number], string>>;
export type RunOptions = {
  config: NightConfig;
  mode: "watch" | "merge";
  durationMs: number;
  maxTasks: number;
  fiveHour: number;
  weekly: number;
  onlyRule: string | null;
};
export class UsageError extends Error {}

function flags(args: string[], allowed: string[]) {
  const result: Record<string, string> = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!.slice(2);
    const value = args[i + 1];
    if (
      !args[i]!.startsWith("--") ||
      !allowed.includes(key) ||
      result[key] !== undefined ||
      !value ||
      value.startsWith("--")
    )
      throw new UsageError("Invalid command flags");
    result[key] = value;
  }
  return result;
}
function pathValue(value: string) {
  return resolve(
    value.startsWith("~/")
      ? resolve(process.env.HOME ?? "", value.slice(2))
      : value,
  );
}
export function validateConfig(value: unknown): NightConfig {
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => !settings.some((name) => name === key))
  )
    throw new UsageError("Unknown night configuration key");
  for (const key of required) validateValue(key, value[key]);
  for (const key of optional)
    if (Object.hasOwn(value, key)) validateValue(key, value[key]);
  const config = value as NightConfig;
  if (!/^[\w.:-]+$/u.test(config["project-key"]))
    throw new UsageError("Invalid SonarQube project key");
  try {
    forkTarget(config.fork, config.fork);
  } catch {
    throw new UsageError("Invalid fork");
  }
  return Object.fromEntries(
    Object.entries(config).map(([key, part]) => [
      key,
      key === "fork" || key === "project-key" ? part : pathValue(part),
    ]),
  ) as NightConfig;
}
function validateValue(key: string, value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0"))
    throw new UsageError(`Invalid night configuration: ${key}`);
  if (
    ["gh", "git", "python38", "python313"].includes(key) &&
    !isAbsolute(value) &&
    !value.startsWith("~/")
  )
    throw new UsageError(`Use an absolute executable path: ${key}`);
}
async function readConfig(path?: string) {
  try {
    const value = strictJson(
      await readFile(path ? pathValue(path) : configFile, "utf8"),
    );
    if (isObject(value)) return value;
  } catch {
    throw new UsageError("Cannot read night configuration");
  }
  throw new UsageError("Invalid night configuration");
}
export async function nightConfig(path?: string) {
  return validateConfig(await readConfig(path));
}
function decimal(
  value: string | undefined,
  scale: number,
  minimum: number,
  maximum: number,
) {
  const scaled = Number(value) * scale;
  const integer = Math.round(scaled);
  if (
    !value ||
    !/^\d+(?:\.\d+)?$/u.test(value) ||
    !Number.isSafeInteger(integer) ||
    integer < minimum ||
    scaled > maximum
  )
    throw new UsageError("Invalid numeric option");
  return integer;
}
export async function runOptions(args: string[]): Promise<RunOptions> {
  if (args.filter((arg) => arg === "--confirm-no-credits").length !== 1)
    throw new UsageError("Confirmation of no paid credits is required");
  const options = flags(
    args.filter((arg) => arg !== "--confirm-no-credits"),
    runFlags,
  );
  const mode = options.mode;
  if (mode !== "watch" && mode !== "merge")
    throw new UsageError("Mode must be watch or merge");
  const onlyRule = options["only-rule"] ?? null;
  if (onlyRule && !Object.hasOwn(policy.allowlist, onlyRule))
    throw new UsageError("Unknown policy rule");
  if (!/^\d+$/u.test(options["max-tasks"] ?? ""))
    throw new UsageError("Task limit must be an integer");
  const durationMs = decimal(options.hours, 3_600_000, 1, 86_400_000);
  const maxTasks = decimal(options["max-tasks"], 1, 1, 10_000);
  const fiveHour = decimal(options["left-5h"], 100, 0, 10_000);
  const weekly = decimal(options["left-week"], 100, 0, 10_000);
  const overrides = settings.flatMap((key) =>
    options[key] === undefined ? [] : [[key, options[key]]],
  );
  const config = validateConfig({
    ...(await readConfig(options.config)),
    ...Object.fromEntries(overrides),
  });
  return { config, mode, durationMs, maxTasks, fiveHour, weekly, onlyRule };
}
export async function resumeOptions(
  args: string[],
): Promise<{ id: string | undefined; root: string; source: RestartSource }> {
  const id = args[0]?.startsWith("--") ? undefined : args[0];
  if (id !== undefined && !runIdPattern.test(id))
    throw new UsageError("Invalid run ID");
  const values = flags(id ? args.slice(1) : args, resumeFlags);
  const source = values["restart-source"] ?? "manual";
  if (source !== "supervise.sh" && source !== "manual")
    throw new UsageError("Invalid restart source");
  const root =
    values["runs-root"] ?? (await readConfig(values.config))["runs-root"];
  validateValue("runs-root", root);
  return { id, root: pathValue(root as string), source };
}

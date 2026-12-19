import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasCode } from "../store/atomic-write.js";
import { isObject } from "../store/canonical-json.js";

export type FixerConfig = {
  provider: "chatgpt";
  fallback: null;
  providers: {
    chatgpt: {
      profile: "chatgpt";
      model: "gpt-6.2-sol";
      utility_model: "gpt-6-luna";
      effort: "low";
      quota: "windows";
    };
    gemini: {
      profile: "gemini";
      model: "gemini-4-hydrogen";
      utility_model: "gemini-4-hydrogen";
      effort: "low";
      quota: "requests_per_day";
      rpd: 20;
    };
  };
};

function matches(value: unknown, fields: Record<string, unknown>): boolean {
  return (
    isObject(value) &&
    Object.keys(value).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, expected]) => value[key] === expected)
  );
}
function providersValid(providers: unknown): boolean {
  if (!isObject(providers) || Object.keys(providers).length !== 2) return false;
  return (
    matches(providers.chatgpt, {
      profile: "chatgpt",
      model: "gpt-6.2-sol",
      utility_model: "gpt-6-luna",
      effort: "low",
      quota: "windows",
    }) &&
    matches(providers.gemini, {
      profile: "gemini",
      model: "gemini-4-hydrogen",
      utility_model: "gemini-4-hydrogen",
      effort: "low",
      quota: "requests_per_day",
      rpd: 20,
    })
  );
}
export function parseFixerConfig(value: unknown): FixerConfig {
  if (!isObject(value)) throw new Error("Invalid Fixer configuration");
  if (value.provider === "gemini" || value.fallback === "gemini")
    throw new Error("Gemini is disabled: S3 found only 20 requests per day");
  if (
    Object.keys(value).length !== 3 ||
    value.provider !== "chatgpt" ||
    value.fallback !== null ||
    !providersValid(value.providers)
  )
    throw new Error("Invalid Fixer configuration");
  return value as FixerConfig;
}
export async function loadFixerConfig(
  path: string | URL,
): Promise<FixerConfig> {
  return parseFixerConfig(JSON.parse(await readFile(path, "utf8")));
}
export function tirionEnv(
  tirionHome: string,
  source: NodeJS.ProcessEnv,
): Record<string, string> {
  if (!source.HOME || !source.PATH)
    throw new Error("Fixer requires HOME and PATH");
  return {
    PATH: source.PATH,
    HOME: source.HOME,
    TIRION_HOME: tirionHome,
    NO_COLOR: "1",
  };
}

function effectiveValue(raw: string, field: string): unknown {
  const value: unknown = JSON.parse(raw);
  if (!isObject(value) || !isObject(value.data) || value.data.field !== field)
    return undefined;
  return value.data.value;
}
export async function checkEffectiveConfig(
  config: FixerConfig,
  command: (args: string[]) => Promise<string>,
): Promise<void> {
  const provider = config.providers.chatgpt;
  const expectations = {
    "roles.build": `profile:${provider.profile}/${provider.model}`,
    "roles.utility": `profile:${provider.profile}/${provider.utility_model}`,
    "routing.enabled": "false",
  };
  for (const [key, expected] of Object.entries(expectations)) {
    const raw = await command(["config", "show", key, "--json"]).catch(
      () => "{}",
    );
    const actual = effectiveValue(raw, key);
    if (
      key === "routing.enabled"
        ? actual !== false && actual !== "false" && actual !== "off"
        : actual !== expected
    )
      throw new Error(`Night Tirion configuration does not match: ${key}`);
  }
  for (const role of ["build", "utility"] as const) {
    const key = `role_options.${role}.service_tier`;
    const raw = await command(["config", "show", key, "--json"]).catch(
      () => "{}",
    );
    const tier = effectiveValue(raw, key);
    if (
      typeof tier === "string" &&
      /^(?:fast|ultrafast|priority)$/iu.test(tier.trim())
    )
      throw new Error(`Night Tirion configuration must not use Fast: ${key}`);
  }
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}
export async function validateHome(path: string): Promise<string> {
  const home = await realpath(path);
  if (!(await lstat(home)).isDirectory())
    throw new Error("Tirion home must be a directory");
  for (let dir = home; ; dir = dirname(dir)) {
    if (
      (await present(join(dir, ".git"))) ||
      ((await present(join(dir, "HEAD"))) &&
        (await present(join(dir, "objects"))) &&
        (await present(join(dir, "refs"))))
    )
      throw new Error("Tirion home is inside a Git repository");
    if (dirname(dir) === dir) return home;
  }
}

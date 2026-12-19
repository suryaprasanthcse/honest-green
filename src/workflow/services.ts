import { statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { policy } from "../config/policy.js";
import { loadSecrets, readEnvValues } from "../config/secrets.js";
import { isCommitSha } from "../store/evidence-types.js";
import { isObject } from "../store/canonical-json.js";

export type NightClock = {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};
export const nightClock: NightClock = {
  now: Date.now,
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  },
};
export function boundedFetch(
  fetcher: typeof fetch,
  signal?: AbortSignal,
): typeof fetch {
  return (url, options) =>
    fetcher(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...[signal, options?.signal].filter((part): part is AbortSignal =>
          Boolean(part),
        ),
      ]),
    });
}
const githubHeaders = {
  accept: "application/vnd.github+json",
  "user-agent": "honest-green-nightshift",
};
export async function readClockDate(fetcher: typeof fetch): Promise<string> {
  const response = await fetcher("https://api.github.com/rate_limit", {
    method: "GET",
    cache: "no-store",
    headers: githubHeaders,
  });
  const date = response.headers.get("date");
  if (!response.ok || !date || !Number.isFinite(Date.parse(date)))
    throw new Error("GitHub clock read failed");
  return date;
}
export async function readMain(fork: string, fetcher: typeof fetch) {
  const response = await fetcher(
    `https://api.github.com/repos/${fork}/commits/${policy.mainBranch}`,
    { method: "GET", cache: "no-store", headers: githubHeaders },
  );
  if (!response.ok) throw new Error("GitHub main read failed");
  const date = response.headers.get("date");
  const value: unknown = await response.json();
  if (
    !date ||
    !Number.isFinite(Date.parse(date)) ||
    !isObject(value) ||
    !isCommitSha(value.sha)
  )
    throw new Error("GitHub main response lacks a valid Date or revision");
  return { date, sha: value.sha };
}
export async function diskBytes(path: string) {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}
export function credentials() {
  const env = fileURLToPath(new URL("../../.env", import.meta.url));
  const secrets = loadSecrets(env);
  return {
    secrets,
    knownValues: [
      ...readEnvValues(env),
      ...Object.values(secrets).filter((value): value is string =>
        Boolean(value),
      ),
    ],
  };
}

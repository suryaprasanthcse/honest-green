import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { readEnvValues } from "./config/secrets.js";

export interface ScanOptions {
  cwd?: string;
  envFile?: string;
  homes?: string[];
  runGit?: (cwd: string) => Buffer[] | null;
}

export interface ScanResult {
  sources: { env: number; auth: number };
  values: number;
  skipped: number;
  scanned: number;
  matches: number;
  failed: number;
}

interface AuthValues {
  values: string[];
  failed: number;
}

const GIT_PATH = "/usr/bin/git";
const MIN_VALUE_LENGTH = 8;
const MIN_AUTH_STRING_LENGTH = 16;
const PROCESS_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  HOME: process.env.HOME,
};

function walkFiles(path: string, onFailure: () => void): string[] {
  if (!existsSync(path)) return [];

  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return [];
    if (!info.isDirectory()) return [path];

    const entries = readdirSync(path, { withFileTypes: true });
    return entries.flatMap((entry) => {
      if (entry.isSymbolicLink()) return [];
      return walkFiles(join(path, entry.name), onFailure);
    });
  } catch {
    onFailure();
    return [];
  }
}

function runGit(args: string[], cwd: string, input?: string): Buffer | null {
  const result = spawnSync(GIT_PATH, args, {
    cwd,
    input,
    maxBuffer: 512 * 1024 * 1024,
    env: PROCESS_ENV,
  });
  return result.status === 0 ? result.stdout : null;
}

function objectIdsFromHistory(cwd: string): string[] | null {
  const history = runGit(["rev-list", "--objects", "--all"], cwd);
  if (history === null) return null;

  const ids = history
    .toString("utf8")
    .split("\n")
    .map((line) => line.split(" ")[0])
    .filter((value): value is string => Boolean(value));
  const tagRefs = runGit(
    ["for-each-ref", "--format=%(objectname)", "refs/tags"],
    cwd,
  );
  if (tagRefs === null) return null;

  ids.push(...tagRefs.toString("utf8").split("\n").filter(Boolean));
  return [...new Set(ids)];
}

function readBatchObjects(cwd: string, objectIds: string[]): Buffer[] | null {
  if (objectIds.length === 0) return [];
  const output = runGit(
    ["cat-file", "--batch"],
    cwd,
    `${objectIds.join("\n")}\n`,
  );
  if (output === null) return null;

  const objects: Buffer[] = [];
  let offset = 0;
  while (offset < output.length) {
    const headerEnd: number = output.indexOf(0x0a, offset);
    if (headerEnd < 0) return null;
    const header: string[] = output
      .toString("utf8", offset, headerEnd)
      .split(" ");
    const size: number = Number(header[2]);
    if (!Number.isSafeInteger(size) || size < 0) return null;

    const contentStart: number = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= output.length || output[contentEnd] !== 0x0a) return null;
    objects.push(output.subarray(contentStart, contentEnd));
    offset = contentEnd + 1;
  }
  return objects;
}

function readHistoryObjects(cwd: string): Buffer[] | null {
  const ids = objectIdsFromHistory(cwd);
  return ids === null ? null : readBatchObjects(cwd, ids);
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return value.length >= MIN_AUTH_STRING_LENGTH ? [value] : [];
  }
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(collectStrings);
  }
  return [];
}

function parseAuthFile(contents: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    return null;
  }
  return collectStrings(parsed);
}

function readAuthValues(homes: string[]): AuthValues {
  const values: string[] = [];
  let failed = 0;

  for (const home of homes) {
    const authPath = join(home, "auth");
    const files = walkFiles(authPath, () => {
      failed += 1;
    });
    if (files.length === 0) continue;

    const beforeHome = values.length;
    for (const file of files) {
      try {
        const contents = readFileSync(file, "utf8");
        if (contents.length === 0) continue;
        const jsonValues = parseAuthFile(contents);
        if (jsonValues !== null) {
          values.push(...jsonValues);
          continue;
        }
        const tokens = contents
          .split(/\s+/)
          .filter((token) => token.length >= MIN_AUTH_STRING_LENGTH);
        values.push(...tokens);
        if (tokens.length === 0 && !file.endsWith(".lock")) failed += 1;
      } catch {
        failed += 1;
      }
    }
    if (values.length === beforeHome) failed += 1;
  }

  return { values, failed };
}

function defaultHomes(): string[] {
  const home = homedir();
  return [
    process.env.TIRION_HOME ?? join(home, ".tirion"),
    process.env.TIRION_NIGHT_HOME ?? join(home, "hg-work", "tirion-home"),
  ];
}

function readProofFiles(root: string, onFailure: () => void): Buffer[] {
  const files = ["runs", "evidence"].flatMap((directory) =>
    walkFiles(join(root, directory), onFailure),
  );
  return files.flatMap((file) => {
    try {
      return [Buffer.from(relative(root, file)), readFileSync(file)];
    } catch {
      onFailure();
      return [];
    }
  });
}

function countMatches(targets: Buffer[], values: string[]): number {
  let matches = 0;
  for (const target of targets) {
    for (const value of values) {
      if (target.includes(Buffer.from(value))) matches += 1;
    }
  }
  return matches;
}

export function scanSecrets(options: ScanOptions = {}): ScanResult {
  const cwd = resolve(options.cwd ?? process.cwd());
  const envFile = options.envFile ?? join(cwd, ".env");
  const homes = options.homes ?? defaultHomes();
  let failed = 0;

  let envValues: string[];
  try {
    envValues = readEnvValues(envFile);
  } catch {
    envValues = [];
    failed += 1;
  }
  const auth = readAuthValues(homes);
  failed += auth.failed;

  const sourceValues = {
    env: [...new Set(envValues)],
    auth: [...new Set(auth.values)],
  };
  const allValues = [...new Set([...sourceValues.env, ...sourceValues.auth])];
  const valuesToScan = allValues.filter(
    (value) => value.length >= MIN_VALUE_LENGTH,
  );
  const skipped = allValues.length - valuesToScan.length;

  const history = options.runGit
    ? options.runGit(cwd)
    : readHistoryObjects(cwd);
  const historyObjects = history ?? [];
  if (history === null) failed += 1;
  const proofFiles = readProofFiles(cwd, () => {
    failed += 1;
  });
  const targets = [...historyObjects, ...proofFiles];

  return {
    sources: { env: sourceValues.env.length, auth: sourceValues.auth.length },
    values: allValues.length,
    skipped,
    scanned: targets.length,
    matches: countMatches(targets, valuesToScan),
    failed,
  };
}

export function printSecretsScan(
  result: ScanResult,
  output: (line: string) => void = console.log,
): number {
  const { env, auth } = result.sources;
  output(
    `env=${env} auth=${auth} values=${result.values} skipped=${result.skipped} ` +
      `scanned=${result.scanned} matches=${result.matches} failed=${result.failed}`,
  );
  return result.matches === 0 && result.failed === 0 ? 0 : 1;
}

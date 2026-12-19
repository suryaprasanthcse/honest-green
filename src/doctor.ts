import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { statfsSync } from "node:fs";
import { loadSecrets, SECRET_KEYS } from "./config/secrets.js";

export interface DoctorOptions {
  nodeVersion?: string;
  npmPath?: string;
  cwd?: string;
  command?: (bin: string, args: string[]) => string | null;
  freeBytes?: (path: string) => number;
}
const run = (bin: string, args: string[]): string | null => {
  try {
    return execFileSync(bin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    }).trim();
  } catch {
    return null;
  }
};
function versionAtLeast(
  version: string,
  major: number,
  minor: number,
): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  return Boolean(
    match &&
    (Number(match[1] ?? 0) > major ||
      (Number(match[1] ?? 0) === major && Number(match[2] ?? 0) >= minor)),
  );
}
export function doctor(
  options: DoctorOptions = {},
  output: (line: string) => void = console.log,
): number {
  const command = options.command ?? run;
  const cwd = options.cwd ?? process.cwd();
  const results: Array<[string, boolean]> = [];
  const nodeVersion = options.nodeVersion ?? process.version;
  results.push(["node>=22.18", versionAtLeast(nodeVersion, 22, 18)]);
  for (const bin of ["git", "gh", "tirion"])
    results.push([bin, command(bin, ["--version"]) !== null]);
  for (const [version, bin] of [
    ["3.8", "python3.8"],
    ["3.13", "python3.13"],
  ] as const)
    results.push([`python${version}`, command(bin, ["--version"]) !== null]);
  const identityName = command("git", ["config", "--get", "user.name"]);
  const identityEmail = command("git", ["config", "--get", "user.email"]);
  results.push(
    ["git.user.name", Boolean(identityName)],
    ["git.user.email", Boolean(identityEmail)],
  );
  const npm = options.npmPath ?? command("npm", ["--version"]) ?? "";
  const npmPath = options.npmPath ?? command("which", ["npm"]) ?? "";
  results.push([
    "npm.not-under-/mnt/c",
    !`${npm} ${npmPath}`.includes("/mnt/c"),
  ]);
  const free =
    options.freeBytes ??
    ((path: string) => statfsSync(path).bavail * statfsSync(path).bsize);
  let diskOkay: boolean;
  try {
    diskOkay = free(cwd) >= 10 * 1024 ** 3;
  } catch {
    diskOkay = false;
  }
  results.push(["disk>=10GB", diskOkay]);
  const secrets = loadSecrets(join(cwd, ".env"));
  let missingKeys = false;
  for (const key of SECRET_KEYS) {
    const present = Boolean(secrets[key]);
    output(`${key}: ${present ? "set" : "missing"}`);
    if (!present) missingKeys = true;
  }
  if (missingKeys) output("warning: one or more keys are missing");
  for (const [name, okay] of results)
    output(`${name}: ${okay ? "available" : "missing"}`);
  return results.every(([, okay]) => okay) ? 0 : 1;
}

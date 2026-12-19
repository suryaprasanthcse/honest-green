import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { lstat, readFile, readlink, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { inside } from "../fixer/worktree.js";
import { hasCode } from "../store/atomic-write.js";

export class SandboxSetupError extends Error {}

export const outputMount = "/witness-out";
const checkoutMount = "/witness-checkout";
const bwrap = "/usr/bin/bwrap";
const system = ["/usr", "/lib", "/lib64", "/bin"];
const timeoutMs = 600_000;
const outputLimit = 16_000_000;
export type PythonEnv = { executable: string; mounts: string[] };
export type SandboxResult = {
  ready: boolean;
  timeout: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
};
export type SandboxExec = (
  python: PythonEnv,
  folder: string,
  out: string,
  args: string[],
) => Promise<SandboxResult>;

export function secretPath(path: string) {
  return path.split("/").some((part) => {
    const name = part.toLowerCase();
    return (
      name === ".env" ||
      name.startsWith(".env.") ||
      [".ssh", ".tirion", "tirion-home", ".config", ".gnupg", ".aws"].includes(
        name,
      )
    );
  });
}

async function cleanMount(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => secretPath(entry.name)))
    throw new Error("Python sandbox mount contains a protected path");
}

async function envRoot(root: string, excluded: string[]) {
  if (system.some((path) => inside(path, root))) return false;
  if (
    root === "/" ||
    inside(root, homedir()) ||
    secretPath(root) ||
    excluded.some((path) => inside(root, path) || inside(path, root))
  )
    throw new Error("Unsafe Python environment mount");
  const entries = await readdir(root);
  if (!entries.includes("pyvenv.cfg") && !entries.includes("lib"))
    throw new Error(
      "Use a dedicated Python installation or virtual environment",
    );
  // Do not mount a general-purpose home or a parent of credential folders.
  if (
    entries.some((name) => ["hg-work", ".git", ".local", ".aws"].includes(name))
  )
    throw new Error("Unsafe Python environment mount");
  await cleanMount(root);
  return true;
}

async function linkDestinations(start: string) {
  let current = resolve(start);
  const destinations: string[] = [];
  for (let hops = 0; hops <= 10; hops++) {
    const parts = current.split(sep).filter(Boolean);
    let prefix: string = sep;
    let found = false;
    for (let index = 0; index < parts.length; index++) {
      prefix = join(prefix, parts[index]!);
      const info = await lstat(prefix).catch(() => null);
      if (!info?.isSymbolicLink()) continue;
      const target = await readlink(prefix);
      const replacement = resolve(
        dirname(prefix),
        target,
        ...parts.slice(index + 1),
      );
      destinations.push(prefix);
      current = replacement;
      found = true;
      break;
    }
    if (!found) return { real: await realpath(current), destinations };
  }
  throw new Error("Python interpreter symlink chain exceeds 10 links or loops");
}

function safeDestination(candidate: string, excluded: string[]) {
  if (
    secretPath(candidate) ||
    excluded.some(
      (path) => inside(candidate, path) || inside(path, candidate),
    ) ||
    candidate === homedir() ||
    inside(candidate, homedir())
  )
    throw new Error("Unsafe Python environment mount destination");
}

function venvHome(config: string) {
  for (const line of config.split("\n")) {
    const separator = line.indexOf("=");
    if (separator >= 0 && line.slice(0, separator).trim() === "home")
      return line.slice(separator + 1).trim() || undefined;
  }
  return undefined;
}

async function addDirectoryLinks(
  candidates: Set<string>,
  destinations: string[],
) {
  for (const destination of destinations) {
    const info = await lstat(destination);
    if (!info.isSymbolicLink()) continue;
    const realTarget = await realpath(destination);
    if (!(await lstat(realTarget)).isDirectory()) continue;
    candidates.add(realTarget);
    candidates.add(destination);
  }
}

async function pythonMounts(candidates: Set<string>, excluded: string[]) {
  const mounts: string[] = [];
  for (const candidate of candidates) {
    const source = await realpath(candidate);
    if (await envRoot(source, excluded)) mounts.push(source);
    if (candidate !== source) {
      safeDestination(candidate, excluded);
      mounts.push(candidate);
    }
  }
  return [...new Set(mounts)];
}

export async function preparePython(
  program: string,
  excluded: string[],
): Promise<PythonEnv> {
  const input = isAbsolute(program) ? resolve(program) : "";
  if (!input || basename(dirname(input)) !== "bin")
    throw new Error("Use an absolute Python executable under bin/");
  const root = await realpath(dirname(dirname(input)));
  const executable = join(root, "bin", basename(input));
  const resolved = await linkDestinations(executable);
  const base = dirname(dirname(resolved.real));
  const config = await readFile(join(root, "pyvenv.cfg"), "utf8").catch(
    () => "",
  );
  const home = venvHome(config);
  const homeInfo = home ? await linkDestinations(resolve(home)) : null;
  const candidates = new Set<string>([root, base]);
  await addDirectoryLinks(candidates, [
    ...resolved.destinations,
    ...(homeInfo?.destinations ?? []),
  ]);
  if (homeInfo) candidates.add(dirname(homeInfo.real));
  return { executable, mounts: await pythonMounts(candidates, excluded) };
}

function outsideMount(mount: string, excluded: string[]) {
  if (excluded.some((path) => inside(mount, path)))
    throw new Error("Witness inputs must be outside the sandbox system mounts");
}

export async function validateSystemMounts(
  excluded: string[],
  mounts = system,
) {
  const seen: string[] = [];
  for (const path of mounts) {
    outsideMount(path, excluded);
    const root = await realpath(path).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    });
    if (root === null) continue;
    outsideMount(root, excluded);
    if (seen.some((prior) => inside(prior, root))) continue;
    seen.push(root);
    await cleanMount(root);
  }
}

function localtimeMount(resolveFile: (path: string) => string) {
  const destination = "/etc/localtime";
  try {
    const source = resolveFile(destination);
    if (source !== destination && !source.startsWith("/usr/share/zoneinfo/"))
      throw new Error("Unsafe localtime sandbox mount");
    return ["--ro-bind", source, destination];
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}

function resolveLocaltime(path: string) {
  const source = realpathSync(path);
  if (!statSync(source).isFile())
    throw new Error("Localtime is not a regular file");
  return source;
}

export function sandboxArgs(
  python: PythonEnv,
  folder: string,
  out: string,
  args: string[],
  resolveFile = resolveLocaltime,
) {
  return [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--hostname",
    "witness",
    "--clearenv",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...system.flatMap((path) => ["--ro-bind-try", path, path]),
    ...localtimeMount(resolveFile),
    ...python.mounts.flatMap((path) => ["--ro-bind", path, path]),
    "--dir",
    "/witness-home",
    "--bind",
    folder,
    checkoutMount,
    "--bind",
    out,
    outputMount,
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/witness-home",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "PYTHONDONTWRITEBYTECODE",
    "1",
    "--setenv",
    "COVERAGE_FILE",
    `${outputMount}/.coverage`,
    "--setenv",
    "PYTHONHASHSEED",
    "0",
    "--remount-ro",
    "/proc",
    "--remount-ro",
    "/dev",
    "--remount-ro",
    "/",
    "--chdir",
    checkoutMount,
    "--info-fd",
    "3",
    "--",
    python.executable,
    ...args,
  ];
}

function killGroup(pid: number | undefined) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error;
  }
}

export type SandboxProcess = Pick<
  ChildProcess,
  "pid" | "stdout" | "stdio" | "once"
>;
type SandboxProcessOps = {
  launch?: (
    program: string,
    args: string[],
    options: SpawnOptions,
  ) => SandboxProcess;
  kill?: (pid: number | undefined) => void;
};
export function sandboxExec(
  signal?: AbortSignal,
  { launch = spawn, kill = killGroup }: SandboxProcessOps = {},
): SandboxExec {
  return async (python, folder, out, args) => {
    signal?.throwIfAborted();
    return new Promise((resolveRun, reject) => {
      const child = launch(bwrap, sandboxArgs(python, folder, out, args), {
        env: {},
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      let ready = false;
      let timeout = false;
      let bytes = 0;
      const data: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stderrBytes = 0;
      const stop = () => kill(child.pid);
      const timer = setTimeout(() => {
        timeout = true;
        stop();
      }, timeoutMs);
      signal?.addEventListener("abort", stop, { once: true });
      child.stdio[3]?.on("data", () => {
        ready = true;
      });
      child.stdio[2]?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        stderr.push(chunk);
        while (stderrBytes > 500 && stderr.length) {
          const excess = stderrBytes - 500;
          const first = stderr[0]!;
          if (first.length <= excess) {
            stderr.shift();
            stderrBytes -= first.length;
          } else {
            stderr[0] = first.subarray(excess);
            stderrBytes -= excess;
          }
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > outputLimit) stop();
        else data.push(chunk);
      });
      child.once("error", (error: Error) =>
        reject(
          new SandboxSetupError(
            `Witness sandbox could not launch /usr/bin/bwrap: ${error.message}${stderrBytes ? `: ${Buffer.concat(stderr).toString("utf8").slice(-500)}` : ""}`,
          ),
        ),
      );
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        if (signal?.aborted || bytes > outputLimit)
          reject(
            new Error("Witness sandbox interrupted or output limit exceeded"),
          );
        else
          resolveRun({
            ready,
            timeout,
            code,
            stdout: Buffer.concat(data).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          });
      });
    });
  };
}

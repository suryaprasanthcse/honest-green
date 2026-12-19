import { spawn } from "node:child_process";
import { fstatSync, constants, statSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hasCode } from "../store/atomic-write.js";

export const findTirion = (path: string) => findExecutable("tirion", path);
export async function findExecutable(
  name: string,
  path: string,
): Promise<string> {
  for (const folder of path.split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const file = join(folder, name);
    try {
      await access(file, constants.X_OK);
      return await realpath(file);
    } catch (error) {
      if (!hasCode(error, "ENOENT") && !hasCode(error, "EACCES")) throw error;
    }
  }
  throw new Error(
    `${name === "tirion" ? "Tirion" : name} executable not found in an absolute PATH entry`,
  );
}
const exec = promisify(execFile);
async function queryGitIdentity(clone: string, key: string): Promise<string> {
  const { stdout } = await exec(
    "/usr/bin/git",
    ["-C", clone, "config", "--get", key],
    {
      env: { HOME: process.env.HOME ?? "/dev/null", PATH: "/usr/bin:/bin" },
    },
  );
  return stdout;
}
export async function gitIdentity(
  clone: string,
  read: (clone: string, key: string) => Promise<string> = queryGitIdentity,
): Promise<{ name: string; email: string }> {
  const query = (key: string) =>
    read(clone, key).then(
      (value) => value.trim(),
      () => "",
    );
  const [name, email] = await Promise.all([
    query("user.name"),
    query("user.email"),
  ]);
  if (!name || !email || /[\r\n<>]/u.test(name + email))
    throw new Error(
      "Set a valid local Git user.name and user.email before fix-one",
    );
  return { name, email };
}

export function configShow(
  program: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let text = "";
    let overflowed = false;
    const stop = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* Process may already have exited. */
        }
      }
    };
    const timer = setTimeout(stop, 10_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (text.length + chunk.length > 65_536) {
        overflowed = true;
        stop();
      } else text += chunk;
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Tirion config probe failed"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !overflowed) resolve(text);
      else reject(new Error("Tirion config probe failed"));
    });
  });
}
export function closedStdin(): boolean {
  try {
    const fd = fstatSync(0);
    return fd.isCharacterDevice() && fd.rdev === statSync("/dev/null").rdev;
  } catch (error) {
    return hasCode(error, "EBADF");
  }
}

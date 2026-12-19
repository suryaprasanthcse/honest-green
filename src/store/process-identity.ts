import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { hasCode } from "./atomic-write.js";
import { isObject } from "./canonical-json.js";

export interface ProcessIdentity {
  pid: number;
  host: string;
  bootId: string;
  startTicks: string;
}

export function isProcessIdentity(value: unknown): value is ProcessIdentity {
  return (
    isObject(value) &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.host === "string" &&
    typeof value.bootId === "string" &&
    typeof value.startTicks === "string" &&
    /^\d+$/u.test(value.startTicks)
  );
}

export async function readProcessIdentity(
  pid: number,
): Promise<ProcessIdentity | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/u);
    const startTicks = fields[19]; // Field 22; fields here start with state (field 3).
    if (!startTicks || !/^\d+$/u.test(startTicks))
      throw new Error("Cannot read process start time from /proc");
    if (fields[0] === "Z" || fields[0] === "X") return null;
    const bootId = (
      await readFile("/proc/sys/kernel/random/boot_id", "utf8")
    ).trim();
    return { pid, startTicks, bootId, host: hostname() };
  } catch (error) {
    if (
      (hasCode(error, "ENOENT") || hasCode(error, "ESRCH")) &&
      process.platform === "linux"
    ) {
      // Distinguish a vanished PID from an unavailable procfs identity source.
      await readFile("/proc/sys/kernel/random/boot_id", "utf8");
      return null;
    }
    throw error;
  }
}

import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { hasCode, removeIfPresent } from "./atomic-write.js";

const reserved = new Set([
  "lock",
  "events.jsonl",
  "events.recovered.txt",
  "night-shift.log",
]);
const fixerRawPath =
  /^tasks\/[a-f0-9]{12}\/(?:05-prompt\.md|07-patch\.diff|06-fix\/attempt-[12]\/launch-[1-9][0-9]*\/stderr\.log)$/u;
const witnessXmlPath =
  /^(?:baseline\/[a-f0-9]{40}\/3\.(?:8|13)\/[a-f0-9]{64}|tasks\/[a-f0-9]{12}\/08-witness\/3\.(?:8|13)\/(?:base|head|head-own-tests))\/junit\.xml$/u;
export function artifactPath(dir: string, relative: string): string {
  const parts = relative.split("/");
  if (
    isAbsolute(relative) ||
    !parts.every((part) => /^[a-z0-9][a-z0-9_.-]*$/iu.test(part)) ||
    !(
      relative.endsWith(".json") ||
      relative.endsWith(".jsonl") ||
      fixerRawPath.test(relative) ||
      witnessXmlPath.test(relative)
    ) ||
    reserved.has(parts[0]!)
  ) {
    throw new Error("Invalid run-relative JSON artifact path");
  }
  return join(dir, ...parts);
}

export async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}

export async function clearTemps(dir: string): Promise<void> {
  for (const entry of await entries(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await clearTemps(path);
    else if (entry.name.endsWith(".tmp")) await removeIfPresent(path);
  }
}

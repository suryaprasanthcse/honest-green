import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadBytes } from "../fixer/files.js";
import { canonicalizeIssue } from "../picker/canonicalize.js";
import {
  canonicalJson,
  isObject,
  type JsonValue,
} from "../store/canonical-json.js";

export async function readFixture<T>(name: string): Promise<T> {
  return JSON.parse(
    await readFile(
      new URL(`../../test/fixtures/${name}.json`, import.meta.url),
      "utf8",
    ),
  ) as T;
}

export async function readCase(
  folder: string,
  base: string,
  issues: readonly unknown[],
) {
  const [json, patch] = await Promise.all([
    loadBytes(join(folder, "case.json")),
    loadBytes(join(folder, "patch.diff")),
  ]);
  if (!json || !patch) return null;
  const metadata: JsonValue = JSON.parse(json.toString());
  if (!isObject(metadata) || !patch.length)
    throw new Error("Malformed case inputs");
  const raw = issues.find(
    (item) => isObject(item) && item.key === metadata.issue_key,
  );
  if (!isObject(raw) || typeof raw.component !== "string")
    throw new Error("Case issue not found in the pinned intake fixture");
  const project = raw.component.split(":", 1)[0]!;
  const issue = canonicalizeIssue(raw, project);
  checkMetadata(metadata, issue, base);
  const next = metadata.before_merge;
  if (next !== undefined && (typeof next !== "string" || !next.trim()))
    throw new Error("before_merge must be a nonempty inline patch");
  return { issue, raw, project, patch, next };
}

function checkMetadata(
  metadata: Record<string, unknown>,
  issue: ReturnType<typeof canonicalizeIssue>,
  base: string,
) {
  if (
    metadata.rule !== issue.rule ||
    metadata.file !== issue.file ||
    metadata.line !== issue.line ||
    !Array.isArray(metadata.uses) ||
    canonicalJson(metadata.uses) !== canonicalJson(issue.uses) ||
    (metadata.base_sha !== undefined && metadata.base_sha !== base)
  )
    throw new Error("Case metadata does not match the pinned issue");
}

import { readFile } from "node:fs/promises";
import { isObject } from "../store/canonical-json.js";
import { hasCode } from "../store/atomic-write.js";

export const object = (value: unknown) => (isObject(value) ? value : {});
export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
export const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : null;
export const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
export const texts = (value: unknown) =>
  list(value).filter((item): item is string => typeof item === "string");

export async function readJson(path: string): Promise<unknown> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value;
  } catch (error) {
    if (error instanceof SyntaxError || hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

export function trustedPr(value: unknown, fork: string | null): string | null {
  if (typeof value !== "string" || !fork) return null;
  // The entire URL must be the canonical PR address, not a Markdown destination supplied by evidence.
  const parts =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/u.exec(
      value,
    );
  if (!parts || parts[1]?.toLowerCase() !== fork.toLowerCase()) return null;
  return value;
}

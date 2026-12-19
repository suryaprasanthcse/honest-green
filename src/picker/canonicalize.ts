import { compareCodeUnits } from "../store/canonical-json.js";
import type { CanonicalIssue, TextRange, UseLocation } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Malformed Sonar response");
  return value as Record<string, unknown>;
}
function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}
function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function range(value: unknown): TextRange | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  const start_line = numberOrNull(item.startLine);
  const end_line = numberOrNull(item.endLine);
  const start_offset = numberOrNull(item.startOffset);
  const end_offset = numberOrNull(item.endOffset);
  if (
    start_line === null ||
    end_line === null ||
    start_offset === null ||
    end_offset === null
  )
    return null;
  return { start_line, end_line, start_offset, end_offset };
}
function componentFile(component: unknown, projectKey: string): string | null {
  if (typeof component !== "string") return null;
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : null;
}
function useOf(parsed: TextRange | null): UseLocation | null {
  return parsed === null
    ? null
    : {
        line: parsed.start_line,
        end_line: parsed.end_line,
        start_offset: parsed.start_offset,
        end_offset: parsed.end_offset,
      };
}
function collectUses(
  item: Record<string, unknown>,
  projectKey: string,
  file: string | null,
  primary: UseLocation | null,
) {
  const uses: UseLocation[] = primary ? [primary] : [];
  let cross_file = false;
  if (Array.isArray(item.flows))
    for (const flowValue of item.flows) {
      const flow = record(flowValue);
      if (!Array.isArray(flow.locations)) continue;
      for (const locationValue of flow.locations) {
        const location = record(locationValue);
        if (componentFile(location.component, projectKey) !== file) {
          cross_file = true;
          continue;
        }
        const used = primary ? useOf(range(location.textRange)) : null;
        if (used) uses.push(used);
      }
    }
  uses.sort(
    (a, b) =>
      a.line - b.line ||
      a.start_offset - b.start_offset ||
      a.end_line - b.end_line ||
      a.end_offset - b.end_offset,
  );
  return { uses, cross_file };
}
export function canonicalizeIssue(
  raw: unknown,
  projectKey: string,
): CanonicalIssue {
  const item = record(raw);
  const key = stringOrNull(item.key);
  if (!key) throw new Error("Sonar issue is missing its key");
  const file = componentFile(item.component, projectKey);
  const primary = range(item.textRange);
  const { uses, cross_file } = collectUses(
    item,
    projectKey,
    file,
    useOf(primary),
  );
  const line = numberOrNull(item.line) ?? primary?.start_line ?? null;
  const effort =
    typeof item.effort === "string" ? parseEffort(item.effort) : null;
  return {
    issue_key: key,
    rule: stringOrNull(item.rule) ?? "",
    file,
    line,
    text_range: primary,
    message: stringOrNull(item.message),
    severity: stringOrNull(item.severity),
    type: stringOrNull(item.type),
    effort_min: effort,
    uses,
    status: stringOrNull(item.issueStatus) ?? stringOrNull(item.status),
    line_hash: stringOrNull(item.hash),
    created_at: stringOrNull(item.creationDate),
    cross_file,
  };
}
export function parseEffort(value: string): number | null {
  const text = value.trim();
  if (text === "") return null;
  let cursor = 0;
  let minutes = 0;
  const units = [
    [/(\d+)d/uy, 480],
    [/(\d+)h/uy, 60],
    [/(\d+)min/uy, 1],
  ] as const;
  for (const [pattern, multiplier] of units) {
    while (/\s/u.test(text[cursor] ?? "")) cursor += 1;
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (match) {
      cursor = pattern.lastIndex;
      minutes += Number(match[1]) * multiplier;
    }
  }
  return cursor === text.length ? minutes : null;
}
export function canonicalizePages(
  pages: readonly unknown[],
  projectKey: string,
): CanonicalIssue[] {
  const all: CanonicalIssue[] = [];
  for (const pageValue of pages) {
    const page = record(pageValue);
    if (!Array.isArray(page.issues))
      throw new Error("Sonar page has no issues array");
    for (const issue of page.issues)
      all.push(canonicalizeIssue(issue, projectKey));
  }
  all.sort((a, b) => compareCodeUnits(a.issue_key, b.issue_key));
  return all;
}

import { policy, type AllowedRule } from "../config/policy.js";
import type { TaskIr } from "../picker/task-ir.js";
import { sha256 } from "../store/canonical-json.js";

const limit = policy.fixer.promptCharacters;
const guidance: Record<AllowedRule, (count: number) => string> = {
  "python:S1192": (count) =>
    `If the module already has a constant with exactly this text, use it. Otherwise add one constant next to the existing module-level constants. Name it for what the text means and for every language that uses it; a generic name can clash. Replace exactly these ${count} uses, all of them, also when one line has more than one, and nothing else. If one of them defines the constant you reuse, leave it. When you are done, the quoted text must appear exactly once in the file: in the constant. The text must not change by a single character.`,
  "python:S117": () =>
    "Rename only the reported local binding and its references, following the local naming convention. Avoid collisions and preserve public names.",
  "python:S125": () =>
    "Remove only the reported commented-out code. Keep documentation, explanations and active code.",
  "python:S1481": () =>
    "Remove only the unused local binding. Preserve evaluation and side effects of its initializer.",
  "python:S1871": () =>
    "Combine only the duplicated branches while preserving which conditions are evaluated and in what order.",
  "python:S6397": () =>
    "Simplify the single-character class without changing the regex match or escaping semantics.",
  "python:S7492": () =>
    "Unpack the comprehension without changing evaluation order, scope, or output.",
};

function quote(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function targetedTest(ir: TaskIr): string {
  const mapped =
    policy.testFiles[ir.target.file as keyof typeof policy.testFiles];
  if (!mapped || !ir.checks.targeted_tests.includes(mapped))
    return "No targeted test is mapped for this file.";
  return `~/hg-work/venv/py313/bin/python -B -m pytest -q -o addopts="" -p no:cacheprovider ${mapped}`;
}

function ranges(ir: TaskIr): { start: number; end: number }[] {
  const result = ir.issue.uses.map((use) => ({
    start: use.line,
    end: use.end_line,
  }));
  const primary = ir.issue.text_range;
  if (primary)
    result.push({ start: primary.start_line, end: primary.end_line });
  else if (ir.issue.line !== null)
    result.push({ start: ir.issue.line, end: ir.issue.line });
  if (!result.length) result.push({ start: 1, end: 1 });
  return result;
}

function windowText(ir: TaskIr, radius: number): string {
  const required = ranges(ir);
  const output: string[] = [];
  for (const window of ir.target.windows) {
    const pieces = window.text.split(/(\r\n|\r|\n)/u);
    let previous = -2;
    for (let line = window.start; line <= window.end; line++) {
      if (
        radius !== Infinity &&
        !required.some(
          ({ start, end }) => line >= start - radius && line <= end + radius,
        )
      )
        continue;
      if (line !== previous + 1) {
        const label =
          window.class === null ? "" : ` (class ${quote(window.class)})`;
        output.push(`\n--- around line ${line}${label}\n`);
      } else {
        output.push(pieces[(line - window.start) * 2 - 1] ?? "\n");
      }
      output.push(quote(pieces[(line - window.start) * 2] ?? ""));
      previous = line;
    }
  }
  return output.join("").replace(/^\n/u, "");
}

export interface RenderedPrompt {
  bytes: Buffer;
  sha256: string;
  characters: number;
  templateVersion: "fix-v1";
  truncated: boolean;
}

function substitute(ir: TaskIr, template: string, radius: number): string {
  const rule = ir.rule.key as AllowedRule;
  if (!Object.hasOwn(guidance, rule)) throw new Error("Unknown Fixer rule");
  const terms: Record<string, string> = {
    "target.file": quote(ir.target.file),
    "rule.key": quote(rule),
    "rule.name": quote(ir.rule.name),
    "issue.statement": quote(ir.issue.statement),
    "target.windows": windowText(ir, radius),
    "rule.guidance": guidance[rule](ir.issue.use_count),
    "limits.max_changed_lines": String(ir.limits.max_changed_lines),
    "checks.pythons.0": quote(ir.checks.pythons[0] ?? "unknown"),
    "commands.targeted_test": targetedTest(ir),
  };
  return template.replace(/\{\{([a-z0-9._]+)\}\}/gu, (_, key: string) => {
    if (!Object.hasOwn(terms, key))
      throw new Error(`Unknown prompt template token: ${key}`);
    return terms[key]!;
  });
}

export function renderPrompt(ir: TaskIr, template: string): RenderedPrompt {
  let text = substitute(ir, template, Infinity);
  let characters = [...text].length;
  const truncated = characters > limit;
  for (
    let radius = policy.windows.otherRadius;
    characters > limit && radius >= 0;
    radius--
  ) {
    text = substitute(ir, template, radius);
    characters = [...text].length;
  }
  if (characters > limit)
    throw new Error("Required prompt exceeds 12,000 characters");
  const bytes = Buffer.from(text);
  return {
    bytes,
    sha256: sha256(bytes),
    characters,
    templateVersion: "fix-v1",
    truncated,
  };
}

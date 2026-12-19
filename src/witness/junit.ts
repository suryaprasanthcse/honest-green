import { sorted, type Outcome } from "./checks.js";

export type TestCase = { classname: string; name: string; outcome: Outcome };
export const testKey = ({
  classname,
  name,
}: Pick<TestCase, "classname" | "name">) => JSON.stringify([classname, name]);

export function pytestKey(id: string) {
  const first = id.indexOf("::");
  const param = id.indexOf("[", first + 2);
  const bound = param === -1 ? id.length : param;
  const last = id.lastIndexOf("::", bound - 1);
  const module = id.slice(0, first).replace(/\.py$/u, "").replaceAll("/", ".");
  const scope = id.slice(first, last).replaceAll("::", ".");
  return testKey({ classname: module + scope, name: id.slice(last + 2) });
}

export type CollectionKind = "base" | "head" | "head-own-tests";

function collectionCounts(summary: string) {
  const match =
    /^(?:(\d+)(?:\/(\d+))? tests?|no tests) collected(?: \((\d+ deselected(?:, \d+ warnings?)?|\d+ warnings?)\))?(?: in \d+(?:\.\d+)?s)?$/u.exec(
      summary,
    );
  if (!match) throw new Error("Missing pytest collection summary");
  const selected = Number(match[1] ?? 0);
  const total = Number(match[2] ?? selected);
  const deselected = Number(
    /^(\d+) deselected/u.exec(match[3] ?? "")?.[1] ?? 0,
  );
  if (
    ![selected, total, deselected].every(Number.isSafeInteger) ||
    total - selected !== deselected
  )
    throw new Error("Missing pytest collection summary");
  return { selected, deselected };
}

export function parseCollection(text: string, kind: CollectionKind = "base") {
  const lines = text.trimEnd().split(/\r?\n/u);
  const { selected, deselected } = collectionCounts(lines.pop()!.trim());
  const ids = lines.filter((line) => /^\S+\.py::/u.test(line));
  const reduced = deselected > 0 || ids.length < selected;
  if (
    (kind === "base" && reduced) ||
    ids.length > selected ||
    new Set(ids).size !== ids.length
  )
    throw new Error("Inconsistent pytest collection IDs");
  return { ids: sorted(ids), reduced };
}

const entities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);
const invalid = () => new Error("Malformed or unsupported pytest JUnit report");
function unescapeXml(value: string): string {
  return value.replace(
    /&([^;&\s]{1,15});|&/gu,
    (_, entity: string | undefined) => {
      if (!entity) throw invalid();
      const named = entities.get(entity);
      if (named !== undefined) return named;
      if (/^#x[\da-f]+$/iu.test(entity))
        return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
      if (/^#\d+$/u.test(entity))
        return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
      throw invalid();
    },
  );
}
function attributes(text: string) {
  const attrs = new Map<string, string>();
  const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/uy;
  while (attr.lastIndex < text.length) {
    const from = attr.lastIndex;
    const match = attr.exec(text);
    if (!match) {
      if (text.slice(from).trim() === "") break;
      throw invalid();
    }
    if (attrs.has(match[1]!)) throw invalid();
    attrs.set(match[1]!, unescapeXml(match[2] ?? match[3]!));
  }
  return attrs;
}
function outcome(tag: string, attrs: Map<string, string>): Outcome | undefined {
  if (tag === "failure") return "failed";
  if (tag === "error") return "error";
  if (tag === "skipped")
    return attrs.get("type") === "pytest.xfail" ? "xfailed" : "skipped";
  return undefined;
}

class JUnit {
  stack: string[] = [];
  cases: TestCase[] = [];
  current: TestCase | undefined;
  seen = new Set<string>();
  root = false;

  start(name: string, attrs: Map<string, string>) {
    const parent = this.stack.at(-1);
    if (parent === undefined) {
      if (this.root || (name !== "testsuites" && name !== "testsuite"))
        throw invalid();
      this.root = true;
    }
    if (name === "testcase") {
      const classname = attrs.get("classname");
      const test = attrs.get("name");
      if (parent !== "testsuite" || this.current || !classname || !test)
        throw invalid();
      this.current = { classname, name: test, outcome: "passed" };
    }
    const result = outcome(name, attrs);
    if (this.current && parent === "testcase" && result) {
      if (this.current.outcome !== "passed") throw invalid();
      this.current.outcome = result;
    }
    this.stack.push(name);
  }

  end(name: string) {
    if (this.stack.pop() !== name) throw invalid();
    if (name !== "testcase") return;
    if (!this.current) throw invalid();
    const key = testKey(this.current);
    if (this.seen.has(key)) throw invalid();
    this.seen.add(key);
    this.cases.push(this.current);
    this.current = undefined;
  }
}

type XmlToken = { token: string; name?: string; body?: string };

function isTagNameChar(char: string) {
  return /[\w:.-]/u.test(char);
}

function quotedEnd(source: string, start: number, quote: string) {
  let index = start + 1;
  while (
    index < source.length &&
    source[index] !== quote &&
    source[index] !== "<"
  )
    index++;
  return source[index] === quote ? index + 1 : -1;
}

function tagAt(source: string, start: number): XmlToken | undefined {
  let index = start + 1;
  if (source[index] === "/") index++;
  const nameStart = index;
  while (index < source.length && isTagNameChar(source[index]!)) index++;
  if (index === nameStart) return undefined;
  const name = source.slice(nameStart, index);
  const bodyStart = index;
  while (index < source.length && source[index] !== ">") {
    const char = source[index]!;
    if (char === "<") return undefined;
    if (char === '"' || char === "'") {
      index = quotedEnd(source, index, char);
      if (index < 0) return undefined;
    } else index++;
  }
  if (source[index] !== ">") return undefined;
  return {
    token: source.slice(start, index + 1),
    name,
    body: source.slice(bodyStart, index),
  };
}

function nextToken(source: string, start: number): XmlToken | undefined {
  if (source[start] === "<") return tagAt(source, start);
  let end = start + 1;
  while (end < source.length && source[end] !== "<") end++;
  return { token: source.slice(start, end) };
}

export function parseJUnit(xml: string): TestCase[] {
  const source = xml.trim().replace(/^<\?xml [^?]*\?>/u, "");
  const junit = new JUnit();
  let offset = 0;
  while (offset < source.length) {
    const parsed = nextToken(source, offset);
    if (!parsed) throw invalid();
    offset += parsed.token.length;
    const { token, name, body } = parsed;
    if (!name) {
      if (junit.stack.length === 0 && token.trim()) throw invalid();
      continue;
    }
    if (token.startsWith("</")) {
      if (body!.trim()) throw invalid();
      junit.end(name);
    } else {
      const selfClosing = body!.endsWith("/");
      junit.start(name, attributes(selfClosing ? body!.slice(0, -1) : body!));
      if (selfClosing) junit.end(name);
    }
  }
  if (junit.stack.length || !junit.root) throw invalid();
  return junit.cases;
}

function escapeXml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\t", "&#9;");
}
const bodyFor: Record<Outcome, string> = {
  passed: "",
  failed: "<failure/>",
  error: "<error/>",
  skipped: "<skipped/>",
  xfailed: '<skipped type="pytest.xfail"/>',
};
export function junitEvidence(cases: readonly TestCase[]) {
  const body = cases
    .map(
      (item) =>
        `<testcase classname="${escapeXml(item.classname)}" name="${escapeXml(item.name)}">${bodyFor[item.outcome]}</testcase>`,
    )
    .join("\n");
  return `<testsuites><testsuite>\n${body}\n</testsuite></testsuites>\n`;
}

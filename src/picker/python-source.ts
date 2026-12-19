import type { UseLocation } from "./types.js";

const stringOpening = /(?:br|rb|fr|rf|r|u|b|f)?(?:'''|"""|'|")/iy;
const word = /[\p{ID_Continue}]+/uy;
const simple = new Map(
  Object.entries({
    "\\": "\\",
    "'": "'",
    '"': '"',
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\x0b",
    "\n": "",
  }),
);
const hexLengths = new Map([
  ["x", 2],
  ["u", 4],
  ["U", 8],
]);

function hexEscape(body: string, start: number, size: number): string {
  const digits = body.slice(start, start + size);
  if (digits.length !== size || !/^[a-f\d]+$/iu.test(digits))
    throw new Error("Malformed Python unicode escape");
  const point = Number.parseInt(digits, 16);
  if (point > 0x10ffff) throw new Error("Invalid Python unicode escape");
  return String.fromCodePoint(point);
}

function decodeEscapes(body: string): string {
  let output = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char !== "\\") {
      output += char;
      continue;
    }
    const code = body[++index]!;
    const replacement = simple.get(code);
    const hexSize = hexLengths.get(code);
    if (replacement !== undefined) output += replacement;
    else if (hexSize !== undefined) {
      output += hexEscape(body, index + 1, hexSize);
      index += hexSize;
    } else if (/[0-7]/u.test(code)) {
      const octal = /^[0-7]{1,3}/u.exec(body.slice(index, index + 3))![0];
      output += String.fromCodePoint(Number.parseInt(octal, 8));
      index += octal.length - 1;
    } else if (code === "N") {
      throw new Error("Named unicode escapes are unsupported");
    } else output += `\\${code}`;
  }
  return output;
}

type Literal = {
  prefix: string;
  bodyStart: number;
  bodyEnd: number;
  closed: boolean;
};
type Token = {
  start: number;
  end: number;
  logicalLine: number;
  literal?: Literal;
};

function scanString(source: string, start: number, opening: string) {
  const quote = /['"]+$/u.exec(opening)![0];
  const prefix = opening.slice(0, -quote.length).toLowerCase();
  const bodyStart = start + opening.length;
  let cursor = bodyStart;
  while (cursor < source.length) {
    if (source.startsWith(quote, cursor))
      return {
        end: cursor + quote.length,
        literal: { prefix, bodyStart, bodyEnd: cursor, closed: true },
      };
    const char = source[cursor];
    if (char === "\n" && quote.length === 1) break;
    cursor += char === "\\" ? 2 : 1;
  }
  return {
    end: cursor,
    literal: { prefix, bodyStart, bodyEnd: cursor, closed: false },
  };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let logicalLine = 0;
  let cursor = 0;
  while (cursor < source.length) {
    const char = source[cursor]!;
    if (char === "#") {
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline;
    } else if (source.startsWith("\\\n", cursor)) cursor += 2;
    else if (/\s/u.test(char)) {
      if (char === "\n" && depth === 0) logicalLine += 1;
      cursor += 1;
    } else {
      const token = tokenAt(source, cursor, logicalLine);
      tokens.push(token);
      if ("([{".includes(char)) depth += 1;
      if (")]}".includes(char)) depth = Math.max(0, depth - 1);
      cursor = token.end;
    }
  }
  return tokens;
}

function tokenAt(source: string, start: number, logicalLine: number): Token {
  stringOpening.lastIndex = start;
  const opening = stringOpening.exec(source)?.[0];
  if (opening)
    return { start, logicalLine, ...scanString(source, start, opening) };
  word.lastIndex = start;
  const length = word.exec(source)?.[0].length ?? 1;
  return { start, end: start + length, logicalLine };
}

function indentation(text: string): number {
  let column = 0;
  for (const char of text) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 8 - (column % 8);
    else if (char === "\f") column = 0;
    else break;
  }
  return column;
}

export function pythonSource(raw: string) {
  const source = raw.replace(/\r\n?/gu, "\n");
  const lines = source.split("\n");
  const starts = [0];
  for (const text of lines) starts.push(starts.at(-1)! + text.length + 1);
  const tokens = tokenize(source);
  const tokenIndices = new Map(
    tokens.map((token, index) => [token.start, index]),
  );

  function position(line: number, offset: number): number {
    const text = lines[line - 1];
    if (text === undefined) throw new Error("Use line is outside source");
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("Invalid Sonar character offset");
    const points = Array.from(text);
    if (offset > points.length)
      throw new Error("Sonar offset is beyond line length");
    return starts[line - 1]! + points.slice(0, offset).join("").length;
  }

  function valueAt(line: number, offset: number, use?: UseLocation): string {
    const index = tokenIndices.get(position(line, offset));
    const token = index === undefined ? undefined : tokens[index];
    if (!token?.literal || index === undefined)
      throw new Error(
        "Use does not start at a supported Python string literal",
      );
    const { prefix, bodyStart, bodyEnd, closed } = token.literal;
    if (!closed) throw new Error("Unterminated Python string literal");
    if (/[fb]/u.test(prefix))
      throw new Error("f-strings and bytes literals are unsupported");
    if (use && token.end !== position(use.end_line, use.end_offset))
      throw new Error("Python literal does not end at the Sonar use end");
    for (const neighbor of [tokens[index - 1], tokens[index + 1]])
      if (neighbor?.literal && neighbor.logicalLine === token.logicalLine)
        throw new Error("Implicit string concatenation is unsupported");
    const body = source.slice(bodyStart, bodyEnd);
    return prefix.includes("r") ? body : decodeEscapes(body);
  }

  return {
    valueAt,
    classAt: (line: number) =>
      classAt(source, tokens, starts[line - 1] ?? source.length),
  };
}

function classAt(
  source: string,
  tokens: Token[],
  target: number,
): string | null {
  const classes: Array<{ indent: number; name: string }> = [];
  let previous = -1;
  for (const token of tokens) {
    if (token.logicalLine === previous) continue;
    const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
    if (lineStart > target) break;
    previous = token.logicalLine;
    const indent = indentation(source.slice(lineStart, token.start));
    while (classes.length && classes.at(-1)!.indent >= indent) classes.pop();
    if (lineStart === target) break;
    const declaration = /^class\s+([\p{ID_Start}_][\p{ID_Continue}]*)/u.exec(
      source.slice(token.start),
    );
    if (declaration) classes.push({ indent, name: declaration[1]! });
  }
  return classes.at(-1)?.name ?? null;
}

export function pythonStringValue(
  source: string,
  line: number,
  offset: number,
): string {
  return pythonSource(source).valueAt(line, offset);
}

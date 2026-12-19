function endOfString(raw: string, start: number) {
  for (let i = start + 1; i < raw.length; i += 1) {
    if (raw[i] === '"') return i;
    if (raw[i] === "\\") i += 1;
  }
  throw new Error("Incomplete JSON string");
}

export function strictJson(raw: string): unknown {
  if (raw.length > 8_000_000) throw new Error("Oversized JSON response");
  const value: unknown = JSON.parse(raw);
  const stack: Array<Set<string> | null> = [];
  let start = 0;
  let end = 0;
  let i = 0;
  while (i < raw.length) {
    switch (raw[i]) {
      case '"':
        start = i;
        i = endOfString(raw, i);
        end = i;
        break;
      case "{":
        stack.push(new Set());
        break;
      case "[":
        stack.push(null);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      case ":": {
        const keys = stack.at(-1)!;
        const decoded = JSON.parse(raw.slice(start, end + 1)) as string;
        if (keys.has(decoded)) throw new Error("Duplicate JSON member");
        keys.add(decoded);
        break;
      }
    }
    i += 1;
  }
  return value;
}

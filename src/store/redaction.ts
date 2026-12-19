import { canonicalJson, type JsonValue } from "./canonical-json.js";

export interface Redactor {
  text(value: string): string;
  json(value: JsonValue): JsonValue;
  recoveredBytes(value: Buffer): Buffer;
}

export function createRedactor(knownValues: Iterable<string>): Redactor {
  const known = [...new Set(knownValues)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const marker = known.some((secret) => "[REDACTED]".includes(secret))
    ? ""
    : "[REDACTED]";
  const escaped = known.map((secret) =>
    secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
  );
  const pattern =
    escaped.length > 0 ? new RegExp(escaped.join("|"), "gu") : null;
  const text = (value: string) => {
    if (!pattern) return value;
    value = value.replaceAll(pattern, () => marker);
    while (pattern.test(value)) value = value.replaceAll(pattern, "");
    return value;
  };
  function json(value: JsonValue): JsonValue {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(json);
    if (value === null || typeof value !== "object") return value;
    const entries = new Map<string, JsonValue>();
    for (const [key, entry] of Object.entries(value)) {
      const safe = text(key);
      if (entries.has(safe))
        throw new Error("Redaction would create duplicate JSON keys");
      entries.set(safe, json(entry));
    }
    return Object.fromEntries(entries);
  }
  function recoveredBytes(value: Buffer): Buffer {
    // Latin-1 is a reversible byte mapping, even for a cut mid-UTF-8 character.
    const encoded = known.map((secret) => canonicalJson(secret).slice(1, -1));
    const bytes = [...known, ...encoded].map((secret) =>
      Buffer.from(secret).toString("latin1"),
    );
    const redactFragment = createRedactor(bytes);
    return Buffer.from(redactFragment.text(value.toString("latin1")), "latin1");
  }
  return { text, json, recoveredBytes };
}

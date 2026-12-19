import { parse } from "dotenv";
import { existsSync, readFileSync } from "node:fs";

export const SECRET_KEYS = [
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "SONAR_TOKEN",
  "GITHUB_TOKEN_FORK",
] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];
export function loadSecrets(
  envPath?: string,
): Record<SecretKey, string | undefined> {
  const parsed =
    envPath && existsSync(envPath) ? parse(readFileSync(envPath)) : {};
  return Object.fromEntries(
    SECRET_KEYS.map((key) => [key, process.env[key] ?? parsed[key]]),
  ) as Record<SecretKey, string | undefined>;
}
export function readEnvValues(envPath: string): string[] {
  if (!existsSync(envPath)) return [];
  const parsed = parse(readFileSync(envPath, "utf8"));
  return Object.values(parsed).filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

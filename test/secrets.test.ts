import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSecrets, readEnvValues } from "../src/config/secrets.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
describe("secrets", () => {
  it("loads values for internal use and handles absent env files", () => {
    const dir = mkdtempSync(join(tmpdir(), "hg-secrets-"));
    dirs.push(dir);
    const file = join(dir, ".env");
    writeFileSync(file, "SONAR_TOKEN=fictional-secret-value\nEMPTY=\n");
    expect(readEnvValues(file)).toEqual(["fictional-secret-value"]);
    expect(loadSecrets(file).SONAR_TOKEN).toBe("fictional-secret-value");
    expect(loadSecrets(join(dir, "missing.env")).SONAR_TOKEN).toBeUndefined();
    expect(readEnvValues(join(dir, "missing.env"))).toEqual([]);
  });
});

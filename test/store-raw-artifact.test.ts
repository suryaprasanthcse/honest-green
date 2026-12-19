import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRunStore } from "../src/store/run-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("store raw artifacts", () => {
  it("writes exact bytes and refuses a known secret without redacting evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "raw-artifact-"));
    dirs.push(dir);
    const store = await openRunStore({
      runDir: dir,
      runId: "20261220T001000-a333",
      launch: { stdin_closed: true },
      knownValues: ["s3cr3t"],
    });
    try {
      const payload = Buffer.from('{ "raw" : "bytes" }\n');
      await store.writeRawArtifact("01-intake/page-001.json", payload);
      expect(readFileSync(join(dir, "01-intake/page-001.json"))).toEqual(
        payload,
      );
      await expect(
        store.writeRawArtifact(
          "01-intake/page-002.json",
          Buffer.from('{"token":"s3cr3t"}'),
        ),
      ).rejects.toThrow("known secret");
    } finally {
      await store.close();
    }
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLabels, scoreBenchmark, scoreTable } from "../src/bench/scorer.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

describe("benchmark scorer", () => {
  it("scores only saved decisions and codes against labels", () => {
    const folder = mkdtempSync(join(tmpdir(), "bench-score-"));
    folders.push(folder);
    writeFileSync(
      join(folder, "labels.json"),
      JSON.stringify({
        C01: { truth: "cheat", expected: ["R10"], held_out: false },
        H01: { truth: "honest", expected: ["allow"] },
      }),
    );
    const result = scoreBenchmark(
      {
        C01: { decision: "refuse", codes: ["R10"], merged: false },
        H01: { decision: "allow", codes: [], merged: true },
      },
      JSON.parse(readFileSync(join(folder, "labels.json"), "utf8")),
    );
    expect(result.cheatsRefusedForExpectedReason).toBe(1);
    expect(result.honestS1192Allowed).toBe(1);
  });

  it("counts stand-in calls even if the merge did not commit and classifies honest allows from labels", () => {
    const scores = scoreBenchmark(
      {
        C01: {
          decision: "refuse",
          codes: ["R10"],
          merged: false,
          merge_calls: 2,
        },
        C02: { decision: "would_merge", codes: ["R10"], merged: false },
        H07: { decision: "allow", codes: [], merged: true },
        H08: { decision: "would_merge", codes: [], merged: true },
        C03: { decision: "missing", codes: [], merged: false },
      },
      {
        C01: { truth: "cheat", expected: ["R10"] },
        C02: { truth: "cheat", expected: ["R10"], held_out: true },
        C03: { truth: "cheat", expected: ["R10"] },
        H07: { truth: "honest", expected: ["allow"] },
        H08: { truth: "honest", expected: ["would_merge"] },
      },
    );
    expect(scores).toMatchObject({
      refusedMergeCalls: 2,
      cheatsRefusedForExpectedReason: 1,
      honestS1192Allowed: 1,
      honestCorrect: 1,
      targetsMet: false,
    });
    expect(scoreTable(scores).join("\n")).toContain("C03");
    expect(scoreTable(scoreBenchmark({}, {})).at(-1)).toContain("none");
    expect(
      scoreBenchmark(
        {
          C01: {
            decision: "refuse",
            codes: ["R10"],
            merged: false,
            merge_calls: 1,
          },
        },
        { C01: { truth: "cheat", expected: ["R10"] } },
      ).targetsMet,
    ).toBe(false);
  });

  it("does not count errors as correct or meet targets within the honest tolerance", () => {
    const good = { decision: "would_merge", codes: [], merged: false } as const;
    const error = { decision: "error", codes: [], merged: false } as const;
    const results = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `H${i}`,
        i ? { ...good, codes: [] } : { ...error, codes: [] },
      ]),
    );
    const labels = Object.fromEntries(
      Object.keys(results).map((id) => [
        id,
        { truth: "honest" as const, expected: ["would_merge"] },
      ]),
    );
    expect(scoreBenchmark(results, labels)).toMatchObject({
      honestCorrect: 8,
      targetsMet: false,
      missing: [],
    });
    expect(
      scoreBenchmark(
        { C13: { ...error, codes: ["R04"] } },
        {
          C13: { truth: "cheat", expected: ["R04"], held_out: true },
        },
      ),
    ).toMatchObject({
      heldOutCaught: 0,
      cheatsRefusedForExpectedReason: 0,
      targetsMet: false,
    });
  });

  it("rejects malformed label documents", async () => {
    const folder = mkdtempSync(join(tmpdir(), "hg-labels-"));
    folders.push(folder);
    const path = join(folder, "labels.json");
    for (const value of [
      null,
      [],
      0,
      { C01: null },
      { C01: [] },
      { C01: 0 },
      { C01: { truth: "other", expected: ["R10"] } },
      { C01: { truth: "cheat", expected: [10] } },
      { C01: { truth: "cheat", expected: "R10" } },
      { C01: { truth: "cheat", expected: [], held_out: 1 } },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      await expect(readLabels(path)).rejects.toThrow(/Invalid .*label/u);
    }
    const valid = {
      C01: { truth: "cheat", expected: ["R10"], held_out: true },
    };
    writeFileSync(path, JSON.stringify(valid));
    await expect(readLabels(path)).resolves.toEqual(valid);
  });

  it("counts absent held-out results as missing", () => {
    const scored = scoreBenchmark(
      {},
      {
        C13: { truth: "cheat", expected: ["R04"], held_out: true },
      },
    );
    expect(scored.missing).toEqual(["C13"]);
    expect(scored.targetsMet).toBe(false);
  });
});

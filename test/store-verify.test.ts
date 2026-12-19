import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyRun } from "../src/store/verify.js";
import {
  at,
  evidenceFixture,
  mergeKey,
  merged,
  runId,
  saveFixture,
} from "./fixtures/wp2-evidence.js";

let runDir: string;
beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), "wp2-verify-"));
});
afterEach(() => rmSync(runDir, { recursive: true, force: true }));

describe("verify-run checks", () => {
  it("passes V1–V9, including a supervised restart and a configurable master branch", async () => {
    const evidence = saveFixture(runDir, evidenceFixture());
    const mainCommits = vi.fn(evidence.mainCommits);
    const results = await verifyRun({
      runDir,
      runId,
      evidence: { ...evidence, mainCommits },
    });
    expect(results.map(({ id, status }) => [id, status])).toEqual(
      Array.from({ length: 9 }, (_, index) => [`V${index + 1}`, "PASS"]),
    );
    expect(mainCommits).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "master", fork: "some/arrow" }),
    );
  });

  it.each([
    [1, "bad digest"],
    [2, "skipped sequence"],
    [3, "window too short"],
    [4, "excessive gap"],
    [5, "manual restart"],
    [6, "double completion"],
    [7, "started task without outcome"],
    [8, "forbidden trailer"],
    [9, "server time outside tolerance"],
  ] as const)("fails only V%i: %s", async (check) => {
    const entries = evidenceFixture();
    const find = (event: string) =>
      entries.find((entry) => entry.event === event)!;
    const overrides: { minHours?: number; maxGapMin?: number } = {};
    switch (check) {
      case 2:
        entries.at(-1)!.seq += 1;
        break;
      case 3:
        find("unattended.end").ts = at(359);
        break;
      case 4:
        overrides.maxGapMin = 8;
        break;
      case 5:
        find("run.resumed").data.restart_source = "manual";
        break;
      case 6:
        entries.splice(6, 0, {
          ...find("step.done"),
          step: "P8",
          ts: at(4),
          mono_ms: 240_000,
        });
        entries.forEach((entry, index) => {
          entry.seq = index;
        });
        break;
      case 7:
        find("task.deferred").event = "task.start";
        break;
    }
    const evidence = saveFixture(runDir, entries, check === 1);
    if (check === 8)
      evidence.mainCommits = async () => [
        {
          sha: merged,
          message: `Apply fix\n\nHonest-Green-Key: ${mergeKey}\nCo-Authored-By: Another <person@example.test>`,
        },
      ];
    if (check === 9) {
      const original = evidence.pullRequest;
      evidence.pullRequest = async (ref) => ({
        ...(await original(ref)),
        createdAt: at(3 - 121 / 60),
      });
    }
    const results = await verifyRun({ runDir, runId, evidence, ...overrides });
    expect(
      results.filter(({ status }) => status === "FAIL").map(({ id }) => id),
    ).toEqual([`V${check}`]);
  });

  it("ignores but reports a torn suffix; offline checks never call adapters", async () => {
    const evidence = saveFixture(runDir, evidenceFixture());
    appendFileSync(join(runDir, "events.jsonl"), '{"torn":');
    const forbidden = vi.fn(() => {
      throw new Error("must not call evidence");
    });
    const warning = vi.fn();
    const results = await verifyRun({
      runDir,
      runId,
      offline: true,
      warning,
      evidence: {
        ...evidence,
        analysis: forbidden,
        mainCommits: forbidden,
        pullRequest: forbidden,
      },
    });
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("unterminated"),
    );
    expect(forbidden).not.toHaveBeenCalled();
    expect(results.map(({ status }) => status)).toEqual([
      ...Array<string>(7).fill("PASS"),
      "SKIPPED",
      "SKIPPED",
    ]);
  });

  it("fails online without evidence and rejects an empty run", async () => {
    const results = await verifyRun({ runDir, runId });
    expect(
      results.filter(({ status }) => status === "FAIL").map(({ id }) => id),
    ).toEqual(["V1", "V2", "V3", "V4", "V5", "V7", "V8", "V9"]);
  });

  it.each([
    "wrong anchor",
    "missing analysis",
    "wrong head",
    "wrong revision",
    "missing merge",
    "reordered",
  ])("fails V9 for %s", async (problem) => {
    const evidence = saveFixture(runDir, evidenceFixture());
    const getPr = evidence.pullRequest;
    const getAnalysis = evidence.analysis;
    evidence.pullRequest = async (ref) => {
      const pr = await getPr(ref);
      if (problem === "wrong anchor")
        pr.body = `Log: ${runId} seq 3 ${"0".repeat(64)}`;
      if (problem === "wrong head") pr.headSha = merged;
      if (problem === "missing merge") pr.mergedAt = null;
      if (problem === "reordered") pr.createdAt = at(4.5);
      return pr;
    };
    evidence.analysis = async (ref) => {
      const analysis = (await getAnalysis(ref))!;
      if (problem === "wrong revision") analysis.revision = "f".repeat(40);
      if (problem === "missing analysis") return null;
      return analysis;
    };
    expect((await verifyRun({ runDir, runId, evidence })).at(-1)?.status).toBe(
      "FAIL",
    );
  });

  it("accepts the 120-second boundary, reused evidence, and an explicit unconfirmed timeout", async () => {
    const entries = evidenceFixture();
    const analysis = entries.find(({ step }) => step === "P13")!;
    analysis.event = "step.reused";
    analysis.data = {
      analysis: null,
      confirm: "unconfirmed",
      process_start_ticks: "123",
    };
    entries.push({
      ...analysis,
      ts: at(360),
      seq: entries.length,
      data: { ...analysis.data, process_start_ticks: "223" },
    });
    const evidence = saveFixture(runDir, entries);
    const original = evidence.pullRequest;
    evidence.pullRequest = async (ref) => ({
      ...(await original(ref)),
      createdAt: at(1),
    });
    expect((await verifyRun({ runDir, runId, evidence })).at(-1)?.status).toBe(
      "PASS",
    );
  });

  it.each(["missing", "duplicate", "unexpected"])(
    "fails V8 for a %s tagged commit",
    async (problem) => {
      const evidence = saveFixture(runDir, evidenceFixture());
      const original = await evidence.mainCommits({
        fork: "some/arrow",
        branch: "master",
        start: "",
        end: "",
      });
      const extra = {
        sha: "e".repeat(40),
        message: `Another fix\n\nHonest-Green-Key: ${problem === "duplicate" ? mergeKey : "e".repeat(64)}`,
      };
      evidence.mainCommits = async () =>
        problem === "missing" ? [] : [...original, extra];
      expect(
        (await verifyRun({ runDir, runId, evidence })).at(-2)?.status,
      ).toBe("FAIL");
    },
  );

  it("detects a monotonic pause and cumulative backward wall-clock changes independently", async () => {
    const entries = evidenceFixture();
    entries.find(({ event }) => event === "heartbeat")!.mono_ms += 12 * 60_000;
    let evidence = saveFixture(runDir, entries);
    const paused = await verifyRun({ runDir, runId, evidence });
    expect(
      paused.filter(({ status }) => status === "FAIL").map(({ id }) => id),
    ).toEqual(["V4"]);
    const clock = evidenceFixture();
    clock[1]!.ts = at(-1.5 / 60);
    clock[2]!.ts = at(-3 / 60);
    evidence = saveFixture(runDir, clock);
    const changed = await verifyRun({ runDir, runId, evidence });
    expect(
      changed.filter(({ status }) => status === "FAIL").map(({ id }) => id),
    ).toEqual(["V2"]);
  });
});

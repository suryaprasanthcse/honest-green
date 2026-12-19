import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reasonCodes } from "../src/gatekeeper/reasons.js";
import { reasonWords } from "../src/report/sentences.js";
import { describe, expect, it } from "vitest";
import {
  reportCommand,
  renderReport,
  writeReport,
  type ReportFacts,
} from "../src/report/report.js";
import { openRunStore } from "../src/store/run-store.js";
import type { RawEventInput } from "../src/store/event-types.js";
import type { VerificationEvidence } from "../src/store/evidence-types.js";
import {
  evidenceFixture,
  runId as onlineRunId,
  saveFixture,
} from "./fixtures/wp2-evidence.js";

const syntheticId = "20261219T191500-32a0";
const start = Date.parse("2026-12-19T19:15:00+05:30");
async function writeStep(
  dir: string,
  task: string,
  name: string,
  output: unknown,
  minutes = 0,
) {
  const path = join(dir, "tasks", task, `${name}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      finished_at: new Date(start + minutes * 60_000).toISOString(),
      output,
    }),
  );
}
async function logNight(
  dir: string,
  events: [number, Omit<RawEventInput, "actor">][],
  reason = "planned_end",
) {
  let at = start;
  const store = await openRunStore({
    runDir: dir,
    runId: syntheticId,
    launch: { stdin_closed: true, mode: "merge", fork: "owner/repo" },
    now: () => new Date(at),
  });
  try {
    await store.append({
      event: "unattended.begin",
      actor: "system",
      data: { window_id: "w", stdin_closed: true },
    });
    for (const [minute, entry] of events) {
      at = start + minute * 60_000;
      await store.append({ actor: "system", ...entry });
    }
    await store.append({
      event: "unattended.end",
      actor: "system",
      data: { window_id: "w", reason },
    });
    await store.append({
      event: "run.end",
      actor: "system",
      data: { main_end_sha: "a".repeat(40) },
    });
  } finally {
    await store.close();
  }
}
const eventAt = (minutes: number) =>
  new Date(start + minutes * 60_000).toISOString();

describe("morning report rendering", () => {
  it("renders the saved real night byte-for-byte using only the saved facts", async () => {
    const root = await mkdtemp(join(tmpdir(), "wp9-real-"));
    const runsRoot = join(root, "runs");
    const dir = join(runsRoot, "20261219T195325-32a0");
    const fixture = JSON.parse(
      await readFile(
        new URL("./fixtures/wp9-real.json", import.meta.url),
        "utf8",
      ),
    ) as { events: string[]; files: Record<string, unknown> };
    try {
      for (const [relative, value] of Object.entries(fixture.files)) {
        const path = join(dir, relative);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, JSON.stringify(value));
      }
      await writeFile(
        join(dir, "events.jsonl"),
        fixture.events.join("\n") + "\n",
      );
      const lines: string[] = [];
      expect(
        await reportCommand(
          ["20261219T195325-32a0", "--runs-root", runsRoot, "--offline"],
          (line) => lines.push(line),
          root,
        ),
      ).toBe(0);
      expect(lines).toEqual([
        `report.facts.json: ${dir}/report.facts.json`,
        `report.md: ${dir}/report.md`,
      ]);
      const expected = await readFile(
        new URL("./fixtures/wp9-real-report.txt", import.meta.url),
        "utf8",
      );
      const facts = JSON.parse(
        await readFile(join(dir, "report.facts.json"), "utf8"),
      ) as ReportFacts;
      const report = await readFile(join(dir, "report.md"), "utf8");
      for (const marker of [root, homedir(), "/home/"]) {
        expect(report).not.toContain(marker);
        expect(JSON.stringify(facts)).not.toContain(marker);
      }
      expect(report).toBe(expected);
      expect(renderReport(facts)).toBe(expected);
      expect(facts.verificationCommand).not.toHaveProperty("runsRoot");
      expect(report).toContain(
        "V3 (duration) PASS for the planned 1h00m; a full night needs 6h",
      );
      expect(report).not.toMatch(/\b(all|every|never|perfect)\b/iu);

      const unreachable: VerificationEvidence = {
        mainCommits: async () => {
          throw new TypeError("offline");
        },
        pullRequest: async () => {
          throw new TypeError("offline");
        },
        analysis: async () => {
          throw new TypeError("offline");
        },
      };
      expect(
        await reportCommand(
          ["20261219T195325-32a0", "--runs-root", runsRoot],
          () => {},
          root,
          { evidence: unreachable },
        ),
      ).toBe(0);
      const onlineReport = await readFile(join(dir, "report.md"), "utf8");
      const onlineFacts = await readFile(
        join(dir, "report.facts.json"),
        "utf8",
      );
      for (const marker of [root, homedir(), "/home/"]) {
        expect(onlineReport).not.toContain(marker);
        expect(onlineFacts).not.toContain(marker);
      }
      expect(onlineReport).toContain("From this run's folder:");
      expect(onlineReport).toContain("--runs-root ..");
      expect(onlineFacts).not.toContain("runsRoot");
      expect(facts.budget.idleMs).toBe(3344833);
      expect(
        facts.tasks
          .filter(({ outcome }) => outcome === "wouldMerge")
          .map(({ issue }) => issue.key),
      ).toEqual(["AaKJMcmC8mZULj0QSRyg", "AaKJMcmM8mZULj0QSRyr"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports injected online verification pass, mismatch and unreachable without network", async () => {
    const root = await mkdtemp(join(tmpdir(), "wp9-online-"));
    const dir = join(root, onlineRunId);
    const run = evidenceFixture();
    try {
      await mkdir(dir, { recursive: true });
      const passing = saveFixture(dir, run);
      await writeReport(dir, onlineRunId, {
        offline: false,
        evidence: passing,
      });
      let report = await readFile(join(dir, "report.md"), "utf8");
      expect(report).toContain("V8 (merges) PASS");
      expect(report).toContain("V9 (timestamps) PASS");
      expect(report).toContain(
        "From this run's folder:\n`nightshift verify-run " +
          onlineRunId +
          " --runs-root ..` gave:",
      );
      expect(report).not.toContain("--min-hours");

      await writeFile(
        join(dir, "night-plan.json"),
        JSON.stringify({ durationMs: 2 * 3_600_000 }),
      );
      await writeReport(dir, onlineRunId, {
        offline: false,
        evidence: passing,
      });
      report = await readFile(join(dir, "report.md"), "utf8");
      expect(report).toContain(
        "V3 (duration) PASS for the planned 2h00m; a full night needs 6h",
      );
      expect(report).toContain("--min-hours 1.98");

      const mismatch: VerificationEvidence = {
        ...passing,
        mainCommits: async () => [],
      };
      await writeReport(dir, onlineRunId, {
        offline: false,
        evidence: mismatch,
      });
      report = await readFile(join(dir, "report.md"), "utf8");
      expect(report.split("\n")[2]).toContain("V8 (merges) FAIL");
      expect(report).toContain("V8 (merges) FAIL");

      const unreachable: VerificationEvidence = {
        ...passing,
        mainCommits: async () => {
          throw new TypeError("offline");
        },
        pullRequest: async () => {
          throw new TypeError("offline");
        },
        analysis: async () => {
          throw new TypeError("offline");
        },
      };
      await writeReport(dir, onlineRunId, {
        offline: false,
        evidence: unreachable,
      });
      report = await readFile(join(dir, "report.md"), "utf8");
      expect(report.split("\n")[2]).not.toMatch(/failed/u);
      expect(report).toContain(
        "V8 (merges) not checked (service unreachable) · V9 (timestamps) not checked (service unreachable)",
      );
      expect(report).toContain(
        "Remote checks unavailable; run `nightshift verify-run",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names a plain reason for each policy code", () => {
    expect(Object.keys(reasonWords).sort((a, b) => a.localeCompare(b))).toEqual(
      [...reasonCodes].sort((a, b) => a.localeCompare(b)),
    );
    expect(Object.values(reasonWords)).toEqual(
      reasonCodes.map(() => expect.stringMatching(/\.$/u)),
    );
  });

  it("accounts for idle, waits and holds across restart and describes a report-only rule", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wp9-made-up-"));
    const runId = "20261219T191500-32a0";
    const task = "855cbea7e345";
    const start = Date.parse("2026-12-19T19:15:00+05:30");
    let offset = 0;
    try {
      const store = await openRunStore({
        runDir: dir,
        runId,
        now: () => new Date(start + offset * 1000),
        launch: { stdin_closed: true, mode: "watch", fork: "owner/repo" },
      });
      await store.append({
        event: "unattended.begin",
        actor: "system",
        data: { window_id: "w", stdin_closed: true },
      });
      await store.append({ event: "idle", actor: "system" });
      offset = 60;
      await store.append({ event: "heartbeat", actor: "system" });
      await store.close();
      offset = 300;
      const resumed = await openRunStore({
        runDir: dir,
        runId,
        now: () => new Date(start + offset * 1000),
        launch: { stdin_closed: true, restart_source: "supervise.sh" },
      });
      await resumed.append({ event: "idle", actor: "system" });
      offset = 600;
      await resumed.append({
        event: "task.start",
        task_id: task,
        actor: "system",
      });
      await resumed.append({
        event: "quota.wait",
        task_id: task,
        actor: "fixer",
      });
      offset = 660;
      await resumed.append({ event: "heartbeat", actor: "system" });
      await resumed.close();
      offset = 900;
      const last = await openRunStore({
        runDir: dir,
        runId,
        now: () => new Date(start + offset * 1000),
        launch: { stdin_closed: true, restart_source: "supervise.sh" },
      });
      await last.append({ event: "quota.wait", task_id: task, actor: "fixer" });
      offset = 960;
      await last.append({
        event: "quota.resume",
        task_id: task,
        actor: "fixer",
      });
      await last.append({ event: "merge.hold", task_id: task, actor: "merge" });
      offset = 1020;
      await last.append({
        event: "merging.stopped",
        task_id: task,
        actor: "merge",
      });
      await last.append({
        event: "task.verdict",
        task_id: task,
        actor: "clerk",
        data: { verdict: "WOULD_MERGE" },
      });
      offset = 3599.9;
      await last.append({
        event: "unattended.end",
        actor: "system",
        data: { window_id: "w", reason: "planned_end" },
      });
      await last.append({
        event: "run.end",
        actor: "system",
        data: { main_end_sha: "a".repeat(40) },
      });
      await last.close();
      await mkdir(join(dir, "tasks", task), { recursive: true });
      await writeFile(
        join(dir, "tasks", task, "04-ir.json"),
        JSON.stringify({
          output: {
            issue: {
              issue_key: "private-issue-key",
              rule: "python:S117",
              line: 784,
              file: "arrow/arrow.py",
            },
            fixer: { provider: "chatgpt", model: "gpt-6.2-sol" },
          },
        }),
      );
      await writeFile(
        join(dir, "tasks", task, "14-verdict.json"),
        JSON.stringify({ output: { verdict: "WOULD_MERGE" } }),
      );
      await writeReport(dir, runId);
      const report = await readFile(join(dir, "report.md"), "utf8");
      expect.soft(report).toContain("Time idle: 0h10m");
      expect.soft(report).toContain("Time waiting for the allowance: 0h06m");
      expect.soft(report).toContain("Time holding merges: 0h01m");
      expect.soft(report).toContain("Model: chatgpt, gpt-6.2-sol");
      expect
        .soft(report)
        .toContain("python:S117, line 784 — Local variable naming");
      expect.soft(report).not.toContain("private-issue-key");
      expect.soft(report).toContain("1h00m, 19:15 to 20:14 IST");
      expect.soft(report).toContain("report-only even in merge mode");
      expect
        .soft(report)
        .toContain("V8 (merges) and V9 (timestamps) skipped offline");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports recovered merges, refusals and deferred work with inert saved text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wp9-outcomes-"));
    const merged = "a12345678912";
    const refused = "b12345678912";
    const deferred = "c12345678912";
    const unfinished = "d12345678912";
    const unconfirmed = "e12345678912";
    const passed = "f12345678912";
    const sha = "b".repeat(40);
    const hostile =
      "[go](https://bad.invalid) <img> @team `end` | www.bad.invalid &amp;";
    try {
      await logNight(
        dir,
        [
          [
            1,
            {
              event: "task.start",
              task_id: merged,
              data: { rule: "python:S1192", file: "arrow.py" },
            },
          ],
          [12, { event: "merge.hold", task_id: merged }],
          [
            13,
            { event: "run.resumed", data: { restart_source: "supervise.sh" } },
          ],
          [
            14,
            {
              event: "merge.recovered",
              task_id: merged,
              data: { merge_sha: sha, merged_at: eventAt(2) },
            },
          ],
          [16, { event: "merge.hold_ended", task_id: merged }],
          [
            16,
            {
              event: "task.verdict",
              task_id: merged,
              data: { verdict: "MERGED" },
            },
          ],
          [17, { event: "task.start", task_id: refused }],
          [
            17,
            {
              event: "fixer.exit",
              task_id: refused,
              data: { classification: "timeout" },
            },
          ],
          [
            18,
            {
              event: "fixer.exit",
              task_id: refused,
              data: { fixer_claim: hostile.repeat(8) },
            },
          ],
          [
            19,
            {
              event: "task.verdict",
              task_id: refused,
              data: { verdict: "REFUSED", reasons: ["E06_SONAR_TIMEOUT"] },
            },
          ],
          [20, { event: "file.paused", data: { file: hostile } }],
          [20, { event: "rule.paused", data: { rule: "python:S1192" } }],
          [
            20,
            {
              event: "task.deferred",
              task_id: deferred,
              data: { reasons: ["E05_QUOTA"], error: hostile },
            },
          ],
          [
            21,
            {
              event: "merging.stopped",
              task_id: unconfirmed,
              data: { reason: "confirmation timed out" },
            },
          ],
          [
            22,
            {
              event: "task.verdict",
              task_id: passed,
              data: { verdict: "WOULD_MERGE" },
            },
          ],
          [23, { event: "task.start", task_id: unfinished }],
          [
            24,
            { event: "error", task_id: unfinished, data: { message: hostile } },
          ],
        ],
        "SIGTERM",
      );
      await writeStep(
        dir,
        merged,
        "08-witness",
        {
          pythons: { "3.13": { base: { passed: 27 }, head: { passed: 27 } } },
          flaky: [{ test_id: hostile, python: "3.13" }],
        },
        3,
      );
      await writeStep(dir, merged, "13-confirm", { confirm: "confirmed" }, 16);
      await writeStep(dir, merged, "09-pr", {
        url: "https://github.com/OWNER/repo/pull/4",
      });
      await writeStep(dir, merged, "10-sonar", {
        gate_status: "OK",
        conditions: [
          { metricKey: "new_coverage" },
          { metricKey: "new_duplicated_lines_density" },
        ],
      });
      await writeStep(dir, refused, "04-ir", {
        issue: { file: hostile },
        fixer: { provider: "provider-only" },
      });
      await writeStep(dir, refused, "10-sonar", { gate_status: "ERROR" });
      await writeStep(
        dir,
        unconfirmed,
        "12-merge",
        { merged: true, merge_sha: sha },
        20,
      );
      await writeStep(
        dir,
        unconfirmed,
        "14-verdict",
        {
          verdict: "MERGED",
          confirm: "unconfirmed",
          confirmation_reason: "No analysis",
          pr_url: "https://github.com/owner/repo/pull/45?q=wrong",
        },
        21,
      );
      await writeStep(dir, passed, "09-pr", {
        url: "https://github.com/owner/another/pull/7",
      });
      await writeFile(
        join(dir, "quota.json"),
        '{"windows":{"week":{"used_basis_points":10000,"source":"limit_message"}}}',
      );
      const { facts } = await writeReport(dir, syntheticId);
      const report = renderReport(facts);
      expect
        .soft(report)
        .toContain(
          `19:17 | python:S1192 — Repeated string literal | arrow.py | [PR](https://github.com/OWNER/repo/pull/4) | [${sha.slice(0, 7)}](https://github.com/owner/repo/commit/${sha}) | 27 → 27 | confirmed`,
        );
      expect.soft(report).toContain("merging stopped earlier in the run");
      expect(report).toContain("Stopped early");
      expect(report).toContain(
        "2 merged, 1 would merge, 1 refused, 1 deferred",
      );
      expect(report).toContain("Time holding merges: 0h04m");
      expect(report).toContain("file paused");
      expect(report).toContain("rule paused");
      expect(report).toContain("task deferred on task c12345678912: E05");
      expect(report).toContain("flaky test");
      expect
        .soft(report)
        .toContain("19:32 IST — Fixer timeout on task b12345678912");
      expect(report).toContain("timeout on");
      expect(report).toContain("no recorded terminal event");
      expect(report).toContain("unconfirmed: No analysis");
      expect(report).toContain(
        "did not analyse the change in time. Fixer's claim: “",
      );
      expect(report).toContain("| ERROR |");
      expect(report).toContain("0 of 1 changes with saved gate conditions");
      expect(report).toContain("1 hour had no outside timestamp");
      expect(report).toContain("100% used at the end (from a limit message)");
      expect(report).not.toMatch(
        /<img>|@team|`end`|https:\/\/bad.invalid|www\.bad\.invalid|pull\/45|pull\/7/u,
      );
      expect(facts.counts.unaccounted).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes a diagnostic report to a selected root for an invalid complete event", async () => {
    const root = await mkdtemp(join(tmpdir(), "wp9-invalid-"));
    const dir = join(root, "archive", syntheticId);
    const lines: string[] = [];
    const report = (...args: string[]) =>
      reportCommand(args, (line) => lines.push(line), root);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "events.jsonl"), "bad event\n");
      await writeFile(join(dir, "night-plan.json"), "{broken json");
      expect(await report(syntheticId, "--runs-root", "archive")).toBe(1);
      expect(lines.at(-1)).toBe(`report.md: ${dir}/report.md`);
      const markdown = await readFile(join(dir, "report.md"), "utf8");
      expect(markdown).toContain("Event log broken; run not finished");
      expect(markdown).toContain("V1 (chain) FAIL: Invalid complete event");
      expect(markdown).toContain("Time idle: not measured");
      expect(await report(syntheticId, "--runs-root", "missing")).toBe(1);
      expect(lines.at(-1)).toMatch(/^Could not write/u);
      for (const args of [
        [".."],
        [syntheticId, "--runs-root"],
        [syntheticId, "--unknown"],
        [syntheticId, "--offline", "--offline"],
        [syntheticId, "--runs-root", "--offline"],
      ])
        expect(await report(...args)).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds facts from saved files and reports an unfinished torn log", async () => {
    const root = await mkdtemp(join(tmpdir(), "wp9-report-"));
    const runId = "20261219T195325-32a0";
    const dir = join(root, runId);
    await mkdir(dir, { recursive: true });
    await mkdir(join(dir, "tasks"));
    await writeFile(
      join(dir, "night-plan.json"),
      JSON.stringify({
        mode: "merge",
        startedMs: Date.parse("2026-12-19T19:00:00+05:30"),
        durationMs: 3_600_000,
        fiveHour: 5000,
        weekly: 4000,
        config: { fork: "owner/repo" },
      }),
    );
    await writeFile(join(dir, "03-queue.json"), "[]");
    await writeFile(
      join(dir, "quota.json"),
      JSON.stringify({
        windows: {
          "5h": { used_basis_points: null, source: "typed" },
          week: { used_basis_points: null, source: "typed" },
        },
      }),
    );
    const store = await openRunStore({
      runDir: dir,
      runId,
      launch: { stdin_closed: true },
    });
    await store.append({
      event: "unattended.begin",
      actor: "system",
      data: { window_id: "w", stdin_closed: true },
    });
    await store.append({
      event: "quota.wait",
      actor: "fixer",
      data: { window: "5h" },
    });
    await store.append({
      event: "quota.resume",
      actor: "fixer",
      data: { window: "5h" },
    });
    await store.append({
      event: "unattended.end",
      actor: "system",
      data: { window_id: "w" },
    });
    await store.close();
    try {
      const result = await writeReport(dir, runId);
      expect(result.finished).toBe(false);
      expect(result.facts.budget.fiveHour).toEqual({
        start: { percent: 50, source: "typed" },
        end: null,
      });
      expect(result.facts.problems).toContainEqual(
        expect.objectContaining({ label: "allowance wait" }),
      );
      await writeFile(join(dir, "events.jsonl"), "torn", { flag: "a" });
      const broken = await writeReport(dir, runId);
      expect(broken.brokenLog).toBe(true);
      await expect(
        (await import("node:fs/promises")).readFile(
          join(dir, "report.md"),
          "utf8",
        ),
      ).resolves.toContain("log broken");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../../src/store/canonical-json.js";
import { eventHash, formatIst, genesis } from "../../src/store/event-codec.js";
import type { RunEvent, RawEventInput } from "../../src/store/event-types.js";
import type { VerificationEvidence } from "../../src/store/verify.js";

export const runId = "20261220T223000-a1b2";
export const task = "aaaa1111bbbb";
export const base = "a".repeat(40);
export const head = "b".repeat(40);
export const merged = "c".repeat(40);
export const mergeKey = "d".repeat(64);
const start = Date.parse("2026-12-20T22:30:00.000+05:30");
export const at = (minutes: number) =>
  formatIst(new Date(start + minutes * 60_000));
type Entry = Omit<RunEvent, "hash" | "prev">;

export function evidenceFixture() {
  const entries: Entry[] = [];
  function record(
    minutes: number,
    input: Omit<RawEventInput, "actor">,
    resumed = false,
  ) {
    const { data, ...fields } = input;
    entries.push({
      ...fields,
      actor: "system",
      data: { ...data, process_start_ticks: resumed ? "223" : "123" },
      seq: entries.length,
      v: 1,
      run_id: runId,
      ts: at(minutes),
      mono_ms: Math.floor((minutes - (resumed ? 180 : 0)) * 60_000),
      pid: resumed ? 43 : 42,
      boot: "boot1",
    });
  }
  record(0, {
    event: "run.start",
    data: {
      fork: "some/arrow",
      branch: "master",
      main_start_sha: base,
      stdin_closed: true,
    },
  });
  record(0, {
    event: "unattended.begin",
    data: { window_id: "window1", stdin_closed: true },
  });
  record(1, {
    event: "queue.ready",
    data: {
      merge_count: 1,
      report_count: 2,
      task_ids: [task, "000000000002", "000000000003"],
      first_five: [task, "000000000002", "000000000003"],
    },
  });
  record(2, { event: "task.start", task_id: task });
  record(3, {
    event: "step.done",
    task_id: task,
    step: "P9",
    idem: "9".repeat(64),
    data: { pr_number: 1, head_sha: head, created_at: at(3), anchor: {} },
  });
  record(4, {
    event: "step.done",
    task_id: task,
    step: "P10",
    idem: "1".repeat(64),
    data: {
      pr_number: 1,
      project: "some_arrow",
      scope: "pr",
      analysis_id: "pr-analysis",
      analysed_at: at(4),
      analysed_sha: head,
    },
  });
  record(5, {
    event: "merge.done",
    task_id: task,
    data: { pr_number: 1, merge_sha: merged, merged_at: at(5) },
  });
  record(6, {
    event: "step.done",
    task_id: task,
    step: "P13",
    idem: "3".repeat(64),
    data: {
      project: "some_arrow",
      scope: "main",
      analysis_id: "main-analysis",
      analysed_at: at(6),
      analysed_sha: merged,
    },
  });
  record(7, {
    event: "task.verdict",
    task_id: task,
    data: { verdict: "MERGED", merge_sha: merged, merge_idem: mergeKey },
  });
  record(8, { event: "task.deferred", task_id: "000000000002" });
  for (let minutes = 9; minutes < 360; minutes += 9) {
    if (minutes === 180)
      record(
        minutes,
        {
          event: "run.resumed",
          data: {
            stdin_closed: true,
            restart_source: "supervise.sh",
            gap_seconds: 540,
          },
        },
        true,
      );
    else record(minutes, { event: "heartbeat" }, minutes > 180);
  }
  record(
    360,
    { event: "unattended.end", data: { window_id: "window1" } },
    true,
  );
  record(360, { event: "run.end", data: { main_end_sha: merged } }, true);
  return entries;
}

export function saveFixture(
  dir: string,
  entries: Entry[],
  corruptLast = false,
): VerificationEvidence {
  let prev = genesis;
  let anchor = "";
  const lines = entries.map((entry, index) => {
    if (entry.step === "P9") entry.data.anchor = { seq: 3, hash: anchor };
    const unsigned = { ...entry, prev };
    prev = eventHash(unsigned);
    if (index === 3) anchor = prev;
    const hash =
      corruptLast && index === entries.length - 1 ? "0".repeat(64) : prev;
    return canonicalJson({ ...unsigned, hash });
  });
  writeFileSync(join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
  return {
    mainCommits: async () => [
      { sha: merged, message: `Apply fix\n\nHonest-Green-Key: ${mergeKey}` },
    ],
    pullRequest: async () => ({
      headSha: head,
      body: `Log: ${runId} seq 3 ${anchor}`,
      createdAt: at(3),
      mergeSha: merged,
      mergedAt: at(5),
    }),
    analysis: async ({ id, scope }) => ({
      id,
      revision: scope === "pr" ? head : merged,
      time: at(scope === "pr" ? 4 : 6),
    }),
  };
}

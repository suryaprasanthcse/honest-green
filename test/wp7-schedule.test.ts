import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { policySha256 } from "../src/config/policy.js";
import { initialAllowance } from "../src/fixer/allowance.js";
import type { QueueTask } from "../src/picker/types.js";
import { openRunStore } from "../src/store/run-store.js";
import { minute } from "../src/store/verify-local.js";
import { history } from "../src/workflow/history.js";
import { planDir, type NightPlan } from "../src/workflow/plan.js";
import { schedule } from "../src/workflow/schedule.js";

const startedMs = 1_800_000_000_000;
const queue: QueueTask[] = Array.from({ length: 4 }, (_, i) => ({
  task_id: String(i).padStart(12, "0"),
  rule: "python:S1192",
  issue_key: `issue-${i}`,
  file: "arrow/locales.py",
  line: 4,
  effort_min: 1,
}));

it("stops admission for disk, time or allowance, and ends after three sequential exceptions", async () => {
  const scenarios = [
    {
      name: "disk",
      reason: "low_disk",
      duration: 60,
      cap: 4,
      weekly: 8000,
      expected: 0,
    },
    {
      name: "short",
      reason: "planned_end_near",
      duration: 19,
      cap: 4,
      weekly: 8000,
      expected: 0,
    },
    {
      name: "quota",
      reason: "E05_QUOTA",
      duration: 60,
      cap: 4,
      weekly: 1000,
      expected: 0,
    },
    {
      name: "auth",
      reason: "E09_SIGN_IN",
      duration: 60,
      cap: 4,
      weekly: 8000,
      expected: 0,
    },
    {
      name: "max-tasks",
      reason: "task_limit",
      duration: 60,
      cap: 2,
      weekly: 8000,
      expected: 2,
    },
    {
      name: "unexpected",
      reason: "pacing",
      duration: 100,
      cap: 4,
      weekly: 8000,
      expected: 3,
    },
    {
      name: "shutdown",
      reason: null,
      duration: 100,
      cap: 4,
      weekly: 8000,
      expected: 1,
    },
  ];
  for (const scenario of scenarios) {
    const root = await mkdtemp(join(tmpdir(), "wp7-limits-"));
    const shutdown = new AbortController();
    const plan: NightPlan = {
      id: "20261220T223000-a555",
      startedMs,
      durationMs: scenario.duration * minute,
      maxTasks: scenario.cap,
      weekly: scenario.weekly,
      mode: "watch",
      fiveHour: 100,
      onlyRule: null,
      policySha: policySha256,
      fixerSha: "fixture",
      identity: { name: "Fixture", email: "fixture@example.invalid" },
      config: {
        fork: "test-owner/arrow",
        "project-key": "test-owner_arrow",
        "runs-root": root,
        clone: "/clone",
        "work-root": "/work",
        "sandbox-root": "/sandbox",
        "tirion-home": "/home",
        python38: "/fake38",
        python313: "/fake313",
      },
    };
    const dir = planDir(plan);
    let now = startedMs;
    const store = await openRunStore({
      runDir: dir,
      runId: plan.id,
      launch: { stdin_closed: true },
      now: () => new Date(now),
    });
    try {
      const quota = initialAllowance(
        { fiveHour: 100, weekly: scenario.weekly },
        now,
      );
      if (scenario.name === "auth") quota.disabled = "auth";
      await store.writeArtifact("quota.json", quota);
      const disk = vi.fn(
        async () => (scenario.name === "disk" ? 4 : 12) * 1024 ** 3,
      );
      const task = vi.fn(async (item: QueueTask) => {
        await store.append({
          actor: "system",
          event: "task.deferred",
          task_id: item.task_id,
          data: {
            reason: scenario.name,
            unexpected: scenario.name === "unexpected",
          },
        });
        if (scenario.name === "shutdown") shutdown.abort("SIGTERM");
      });
      const result = await schedule({
        plan,
        store,
        queue,
        signal: shutdown.signal,
        clock: {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        },
        disk,
        task,
        cleanup: async () => {},
      });
      const events = await history(dir);
      expect(task, scenario.name).toHaveBeenCalledTimes(scenario.expected);
      expect(
        events.filter(({ event }) => event === "task.start"),
        scenario.name,
      ).toHaveLength(scenario.expected);
      if (scenario.reason)
        expect(
          events.some(
            ({ event, data }) =>
              event === "idle" && data.reason === scenario.reason,
          ),
          scenario.name,
        ).toBe(true);
      if (["auth", "quota"].includes(scenario.name))
        expect(
          events.filter(({ event }) => event === "task.deferred"),
        ).toHaveLength(queue.length);
      if (scenario.name === "unexpected")
        expect(result).toBe("unexpected_error_limit");
      if (scenario.name === "shutdown") expect(result).toBe("signal");
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

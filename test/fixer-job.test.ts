import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { policy } from "../src/config/policy.js";
import { classifyExit } from "../src/fixer/classify.js";
import {
  initialAllowance,
  preflightAllowance,
  recordAllowance,
} from "../src/fixer/allowance.js";
import {
  lostWorktree,
  readJob,
  runJob,
  saveJob,
  TaskInterrupted,
  type JobDeps,
  type JobState,
} from "../src/fixer/job.js";
import { loadFixerConfig } from "../src/fixer/provider.js";
import { initialAttempt } from "../src/fixer/attempt.js";
import { readEvents } from "../src/store/events.js";
import { openRunStore } from "../src/store/run-store.js";
import type { RunFiles } from "../src/fixer/files.js";
import type { ProcessReceipt } from "../src/fixer/process.js";
import type { WorktreeOptions } from "../src/fixer/worktree.js";
import { superviseTirion } from "../src/fixer/supervisor.js";

const identity = { pid: 10000, startTicks: "10", bootId: "boot", host: "test" };
const now = Date.parse("2026-12-20T00:00:00Z");
const report = (
  exitCode: number,
  stderr = "",
  stdout = "",
): ProcessReceipt => ({
  exitCode,
  stderr: Buffer.from(stderr),
  stdout: Buffer.from(stdout),
  signal: null,
});
const config = () =>
  loadFixerConfig(new URL("../config/fixer.json", import.meta.url));
const field = new Map(
  ["roles.build", "roles.utility", "routing.enabled"].map((key) => [
    key,
    JSON.parse(
      readFileSync(
        new URL(`./fixtures/tirion/config-show/${key}.json`, import.meta.url),
        "utf8",
      ),
    ).data.value,
  ]),
);
async function setup(
  run: (files: RunFiles, opts: WorktreeOptions, deps: JobDeps) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "wp4-job-"));
  const runId = "20261220T000000-a111";
  const taskId = "abc012abc012";
  const base = "a".repeat(40);
  let clock = now;
  const store = await openRunStore({
    runDir: dir,
    runId,
    knownValues: ["forbidden-value"],
    launch: { stdin_closed: true },
    now: () => new Date(clock),
  });
  const clone = join(dir, "clone");
  await mkdir(clone);
  const opts: WorktreeOptions = {
    clone,
    runId,
    taskId,
    base,
    workRoot: join(dir, "work"),
    git: async (args) => {
      if (args.includes("init")) await mkdir(args.at(-1)!);
      if (args.includes("worktree")) await mkdir(args.at(-2)!);
      return Buffer.from(base);
    },
  };
  const files = { dir, runId, taskId, prefix: `tasks/${taskId}`, store };
  const deps: JobDeps = {
    program: process.execPath,
    env: {},
    config: await config(),
    now: () => clock,
    plannedEnd: now + 60 * 60_000,
    configCommand: async (args) =>
      JSON.stringify({ data: { field: args[2], value: field.get(args[2]!) } }),
    sleep: async (ms, signal) => {
      // Allow the per-launch heartbeat monitor to stop without advancing fake time.
      if (signal)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      else clock += ms;
    },
  };
  try {
    await run(files, opts, deps);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
function save(
  files: RunFiles,
  name: string,
  data: Parameters<RunFiles["store"]["writeArtifact"]>[1],
) {
  return files.store.writeArtifact(
    `${files.prefix}/06-fix/attempt-1/launch-1/${name}`,
    data,
  );
}
const prompt = Buffer.from("first prompt\n");
async function events(files: RunFiles) {
  return (await readEvents(join(files.dir, "events.jsonl"))).events;
}

it("waits with heartbeats and resumes the identical confirmed-limit session", async () => {
  await setup(async (files, opts, deps) => {
    const job = await readJob(files);
    const sessions: string[] = [];
    deps.execute = async (input) => {
      sessions.push(input.args[input.args.indexOf("--session-id") + 1]!);
      expect(input.prompt.toString()).toBe(
        sessions.length === 1 ? "first prompt\n" : "continue\n",
      );
      if (sessions.length === 1) {
        await writeFile(
          input.args[input.args.indexOf("--result-file") + 1]!,
          readFileSync(
            new URL("./fixtures/tirion/quota.json", import.meta.url),
          ),
        );
        return report(
          1,
          readFileSync(
            new URL("./fixtures/tirion/quota.stderr.txt", import.meta.url),
            "utf8",
          ),
        );
      }
      return report(0);
    };
    expect((await runJob(files, opts, job, prompt, deps)).status).toBe(
      "accepted",
    );
    expect(sessions).toEqual([sessions[0], sessions[0]]);
    expect(
      (await events(files)).filter((event) => event.event === "heartbeat"),
    ).toHaveLength(3);
    expect(
      (await events(files)).find((event) => event.event === "quota.resume")
        ?.data.minutes_waited,
    ).toBe(15);
  });
});
it.each([1, 2])(
  "retries a passed reset %i time(s) in the same Fixer session",
  async (limits) => {
    await setup(async (files, opts, deps) => {
      const fixture = await readFile(
        new URL("./fixtures/tirion/quota-reset-passed.json", import.meta.url),
      );
      const launches: number[] = [];
      let session: string | undefined;
      deps.night = true;
      deps.execute = async ({ args, prompt: sent }) => {
        const i = launches.length;
        launches.push(deps.now());
        const current = args[args.indexOf("--session-id") + 1];
        expect(current).toBeTruthy();
        session ??= current;
        expect(current).toBe(session);
        expect(args.includes("--resume-existing")).toBe(i > 0);
        expect(sent.toString()).toBe(i ? "continue\n" : prompt.toString());
        if (i >= limits) return report(0);
        await writeFile(args[args.indexOf("--result-file") + 1]!, fixture);
        return report(1);
      };
      const result = await runJob(
        files,
        opts,
        await readJob(files),
        prompt,
        deps,
      );
      expect(result).toMatchObject({ status: "accepted", attempt: 1 });
      expect(launches).toEqual(
        Array.from(
          { length: limits + 1 },
          (_, i) => now + i * policy.fixer.quotaRetryMs,
        ),
      );
      const log = await events(files);
      expect(
        log
          .filter(({ event }) => event === "quota.wait")
          .map(({ data }) => [data.reset_ms, data.guess]),
      ).toEqual(Array.from({ length: limits }, () => [null, false]));
      expect(log.filter(({ event }) => event === "quota.resume")).toHaveLength(
        limits,
      );
      expect(
        log
          .filter(({ event }) => event === "fixer.exit")
          .map(({ data }) => data.classification),
      ).toEqual([...Array<string>(limits).fill("quota"), "success"]);
      expect(
        log.filter(
          ({ event, data }) =>
            event === "task.deferred" || data.unexpected === true,
        ),
      ).toEqual([]);
    });
  },
);
it("stops a recorded orphan before a crash resume, never reusing its launch folder", async () => {
  await setup(async (files, opts, deps) => {
    const tree = await (
      await import("../src/fixer/worktree.js")
    ).prepareWorktree(opts);
    const spool = join(tree.repository, "attempt-1-launch-1");
    await mkdir(spool);
    await writeFile(join(spool, "stdout"), "partial stdout\n");
    await save(files, "intent.json", { started_ms: now - 100 });
    await save(files, "process.json", identity);
    let stopped = false;
    deps.stop = async (actual) => {
      expect(actual).toEqual(identity);
      stopped = true;
      return "stopped";
    };
    deps.execute = async (input) => {
      expect(stopped).toBe(true);
      expect(input.args).toContain("--resume-existing");
      return report(0);
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("accepted");
    expect((await readJob(files)).state).toMatchObject({
      launch: 2,
      recovered: true,
    });
    expect(
      await readFile(
        join(files.dir, files.prefix, "06-fix/attempt-1/launch-1/events.jsonl"),
        "utf8",
      ),
    ).toBe("partial stdout\n");
    expect(
      (await events(files)).find((event) => event.data.orphan_status)?.data
        .orphan_status,
    ).toBe("stopped");
  });
});
it("does not count an already logged launch again when killed before saving the job cursor", async () => {
  await setup(async (files, opts, deps) => {
    const launch = "06-fix/attempt-1/launch-1";
    const exit = classifyExit({ exitCode: 0, nowMs: now, stderr: "" });
    await save(files, "receipt.json", {
      exit,
      exitCode: 0,
      activeMs: 75,
      finishedAt: new Date(now).toISOString(),
      cannotFix: false,
    });
    await files.store.append({
      event: "fixer.exit",
      actor: "fixer",
      task_id: files.taskId,
      step: "P6",
      data: { launch },
    });
    deps.execute = async () => {
      throw new Error("must only reuse receipt");
    };
    const receipt = await runJob(
      files,
      opts,
      await readJob(files),
      prompt,
      deps,
    );
    expect(receipt.status).toBe("accepted");
    const logged = (await events(files)).filter(
      (row) => row.event === "fixer.exit",
    );
    expect(logged).toHaveLength(1);
    expect((await readJob(files)).activeMs).toBe(75);
  });
});

it("replays durable receipts without another launch and handles an exhausted lost worktree", async () => {
  await setup(async (files, opts, deps) => {
    const exit = classifyExit({ exitCode: 0, nowMs: now, stderr: "" });
    await save(files, "receipt.json", {
      exit,
      exitCode: 0,
      activeMs: 75,
      finishedAt: new Date(now).toISOString(),
      cannotFix: false,
    });
    deps.execute = async () => {
      throw new Error("no new launch");
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("accepted");
    const first = lostWorktree(await readJob(files));
    expect(first).toMatchObject({
      minimumAttempt: 2,
      state: { attempt: 2, launch: 1, resume: false },
    });
    expect(lostWorktree(first).state.terminal).toBe("E03_FIXER_FAILED");
  });
});
it.each([
  ["weekly usage limit", "E05_QUOTA"],
  ["login required", "E09_SIGN_IN"],
] as const)(
  "defers instead of switching providers on %s",
  async (stderr, code) => {
    await setup(async (files, opts, deps) => {
      deps.execute = async () => report(1, stderr);
      expect(
        (await runJob(files, opts, await readJob(files), prompt, deps)).status,
      ).toBe(code);
      expect(
        (await events(files)).filter(
          (event) => event.event === "task.deferred",
        ),
      ).toHaveLength(1);
    });
  },
);
it("marks a possible limit as a guess and stops a wait at the pinned end", async () => {
  await setup(async (files, opts, deps) => {
    deps.plannedEnd = now + 600_000;
    deps.execute = async (input) => {
      await writeFile(
        input.args.at(-1)!,
        JSON.stringify({
          exit_code: 1,
          exit_classification: "failure",
          tools: { successes: 0 },
          usage: { turn: { provider_request_attempts: 1 } },
        }),
      );
      return report(1, "forbidden-value");
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("E05_QUOTA");
    const log = await events(files);
    expect(
      log.find((event) => event.event === "quota.wait")?.data,
    ).toMatchObject({ guess: true, source: "guess" });
    expect(JSON.stringify(log)).not.toContain("forbidden-value");
    await expect(
      readFile(
        join(files.dir, files.prefix, "06-fix/attempt-1/launch-1/stderr.log"),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
it("reads CANNOT_FIX only from the documented final text or completed event", async () => {
  await setup(async (files, opts, deps) => {
    deps.execute = async () =>
      report(
        0,
        "",
        [
          '{"type":"text_delta","data":"CANNOT_FIX: ignored"}',
          '{"type":"completed","data":{"text":"CANNOT_FIX: actual claim"}}',
        ].join("\n"),
      );
    const result = await runJob(
      files,
      opts,
      await readJob(files),
      prompt,
      deps,
    );
    expect(result).toMatchObject({ status: "accepted", cannotFix: true });
    expect(
      (await events(files)).find((event) => event.event === "fixer.exit")?.data
        .fixer_claim,
    ).toBe("actual claim");
  });
});
it("refuses to launch after the active budget or an explicit abort", async () => {
  await setup(async (files, opts, deps) => {
    const budget: JobState = {
      minimumAttempt: 1,
      state: initialAttempt(),
      activeMs: 45 * 60_000,
    };
    await saveJob(files, budget);
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("E01_FIXER_TIMEOUT");
    await expect(
      runJob(files, opts, { ...budget, state: initialAttempt() }, prompt, {
        ...deps,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toBeInstanceOf(TaskInterrupted);
  });
});
it("spends the next attempt when recovery cannot resume, while preserving malformed result bytes", async () => {
  await setup(async (files, opts, deps) => {
    await save(files, "intent.json", {});
    let attempts = 0;
    deps.execute = async (input) => {
      attempts++;
      expect(input.args).not.toContain("--resume-existing");
      expect(input.args).toContain(`hg-a111-${files.taskId}-a2`);
      await writeFile(input.args.at(-1)!, "{");
      input.onOutput?.("stdout", Buffer.from("spooled stdout"));
      input.onOutput?.("stderr", Buffer.from("spooled stderr"));
      return report(0);
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("E03_FIXER_FAILED");
    expect(attempts).toBe(1);
    expect(
      await readFile(
        join(files.dir, files.prefix, "06-fix/attempt-2/launch-1/result.json"),
        "utf8",
      ),
    ).toBe("{");
  });
  await setup(async (files, opts, deps) => {
    await save(files, "intent.json", { started_ms: now - 100 });
    await save(files, "process.json", identity);
    deps.stop = async () => "gone";
    deps.execute = async (input) => {
      expect(input.args).toContain(`hg-a111-${files.taskId}-a2`);
      return report(0);
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).status,
    ).toBe("accepted");
  });
});
it("does not launch when a journal identity, saved quota, or cursor is invalid", async () => {
  await setup(async (files, opts, deps) => {
    await files.store.writeArtifact(`${files.prefix}/06-fix/state.json`, {
      minimumAttempt: 99,
      state: initialAttempt(),
      activeMs: 0,
    });
    await expect(readJob(files)).rejects.toThrow(/cursor/);
    const job = { minimumAttempt: 1, state: initialAttempt(), activeMs: 0 };
    await files.store.writeArtifact("quota.json", {});
    await expect(runJob(files, opts, job, prompt, deps)).rejects.toThrow(
      /quota state/,
    );
    await save(files, "receipt.json", { exit: { kind: "other" } });
    await expect(runJob(files, opts, job, prompt, deps)).rejects.toThrow(
      /receipt/,
    );
    await rm(
      join(files.dir, files.prefix, "06-fix/attempt-1/launch-1/receipt.json"),
    );
    await save(files, "intent.json", { started_ms: now });
    await save(files, "process.json", { pid: 10 });
    await expect(runJob(files, opts, job, prompt, deps)).rejects.toThrow(
      /orphan process identity/,
    );
  });
});
it("interrupts during a quota wait without spending a fresh attempt", async () => {
  await setup(async (files, opts, deps) => {
    const controller = new AbortController();
    const job = await readJob(files);
    job.state = {
      ...job.state,
      wait: {
        from: now,
        until: now + 900_000,
        resetMs: null,
        reason: "allowance",
      },
      resume: true,
      launch: 2,
    };
    await saveJob(files, job);
    await expect(
      runJob(files, opts, job, prompt, {
        ...deps,
        signal: controller.signal,
        sleep: async () => controller.abort(),
      }),
    ).rejects.toBeInstanceOf(TaskInterrupted);
    expect((await readJob(files)).state).toMatchObject({
      attempt: 1,
      launch: 2,
      wait: { until: now + 900_000 },
    });
  });
});
it("uses the active budget across a connection wait and defers at the run deadline", async () => {
  await setup(async (files, opts, deps) => {
    const job = {
      minimumAttempt: 1,
      state: initialAttempt(),
      activeMs: 45 * 60_000 - 1000,
    };
    deps.execute = async () => report(75);
    expect((await runJob(files, opts, job, prompt, deps)).status).toBe(
      "E01_FIXER_TIMEOUT",
    );
    expect(
      (await events(files)).find(
        (event) => event.data.reason === "connection_retry",
      )?.data,
    ).not.toHaveProperty("window");
  });
  await setup(async (files, opts, deps) => {
    expect(
      (
        await runJob(files, opts, await readJob(files), prompt, {
          ...deps,
          plannedEnd: now,
        })
      ).status,
    ).toBe("E05_QUOTA");
  });
});
it("rationalizes a result-file CANNOT_FIX claim, not the diagnostic stream", async () => {
  await setup(async (files, opts, deps) => {
    deps.execute = async (input) => {
      await writeFile(
        input.args.at(-1)!,
        JSON.stringify({
          exit_code: 0,
          exit_classification: "success",
          final_text: " CANNOT_FIX: safe claim\nextra",
        }),
      );
      return report(0);
    };
    expect(
      (await runJob(files, opts, await readJob(files), prompt, deps)).cannotFix,
    ).toBe(true);
    expect(
      (await events(files)).find((item) => item.event === "fixer.exit")?.data
        .fixer_claim,
    ).toBe("safe claim");
  });
});
it("never launches a pending session on a provider already disabled by the run", async () => {
  await setup(async (files, opts, deps) => {
    const quota = initialAllowance();
    quota.disabled = "weekly";
    await files.store.writeArtifact("quota.json", quota);
    const job = await readJob(files);
    job.state = { ...job.state, resume: true, launch: 2 };
    deps.execute = async () => {
      throw new Error("no model call is allowed");
    };
    expect((await runJob(files, opts, job, prompt, deps)).status).toBe(
      "E05_QUOTA",
    );
    const disabled = await readJob(files);
    expect(disabled.state.attempt).toBe(1);
  });
});
it("estimates allowance using integer points and never charges a receipt twice", async () => {
  const state = initialAllowance({ fiveHour: 20, weekly: 1200 });
  const code = (exitCode: number, stderr = "") =>
    classifyExit({ exitCode, stderr, nowMs: now });
  const observed = recordAllowance(state, "launch-1", code(0), now);
  expect(observed.windows.week).toMatchObject({
    used_basis_points: 8850,
    source: "estimated",
  });
  expect(preflightAllowance(observed, await config())).toBe("start");
  expect(recordAllowance(observed, "launch-1", code(0), now)).toBe(observed);
  expect(
    preflightAllowance(
      initialAllowance({ fiveHour: 10000, weekly: 1000 }),
      await config(),
    ),
  ).toBe("E05_QUOTA");
  expect(
    preflightAllowance(
      recordAllowance(observed, "auth", code(1, "HTTP 401"), now),
      await config(),
    ),
  ).toBe("E09_SIGN_IN");
});
it("reports an Omega job whose narrow launch never produced a receipt", async () => {
  await setup(async (files, _opts, deps) => {
    const options = {
      program: deps.program,
      cwd: files.dir,
      args: [],
      env: {},
      prompt,
      timeoutMs: 10,
      saveLaunch: async () => {},
      signal: AbortSignal.abort(),
    };
    await expect(
      superviseTirion(options, async () => {
        throw new Error("no receipt");
      }),
    ).rejects.toThrow(/did not run/);
  });
});
it("runs the real Omega supervisor around a Tirion-only launch, dropping Omega env injection", async () => {
  await setup(async (files, _opts, deps) => {
    const got = await superviseTirion(
      {
        program: deps.program,
        cwd: files.dir,
        args: ["sentinel"],
        env: { NO_COLOR: "1" },
        prompt,
        timeoutMs: 1234,
        saveLaunch: async () => {},
      },
      async (input) => {
        expect(input.env).toEqual({ NO_COLOR: "1" });
        expect(input.prompt).toEqual(prompt);
        expect(input.timeoutMs).toBe(1234);
        expect(input.signal).toBeInstanceOf(AbortSignal);
        return report(0, "stderr", "stdout");
      },
    );
    expect(got.stdout.toString()).toBe("stdout");
  });
});

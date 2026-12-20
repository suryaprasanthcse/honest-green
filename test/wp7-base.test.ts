import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readJob } from "../src/fixer/job.js";
import { openRunStore } from "../src/store/run-store.js";
import {
  applyRetry,
  baseFor,
  pinRetry,
  retryState,
  sourceFor,
  type SourceExec,
} from "../src/workflow/base.js";
import { type NightPlan } from "../src/workflow/plan.js";
import { nightClock } from "../src/workflow/services.js";
import type { TaskServices } from "../src/workflow/task.js";

it("selects the newest analysed base only after merging stops, without relaxing retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wp7-stopped-base-"));
  const runId = "20261220T223000-abcd";
  const taskId = "123456789abc";
  const prefix = `tasks/${taskId}`;
  const store = await openRunStore({
    runDir: dir,
    runId,
    launch: { stdin_closed: true },
  });
  const files = { dir, prefix, runId, taskId, store };
  const plan = {
    config: {
      fork: "fixture-owner/arrow",
      "project-key": "fixture-owner_arrow",
    },
  } as NightPlan;
  const main = "a".repeat(40);
  const newest = "b".repeat(40);
  const older = "c".repeat(40);
  const date = "2026-12-19T10:00:00+0000";
  let analyses = [
    { key: "newest", revision: newest, date },
    { key: "older", revision: older, date: "2026-12-19T09:00:00+0000" },
  ];
  const signal = new AbortController().signal;
  const svc: TaskServices = {
    clock: nightClock,
    signal,
    fetch: async (url) =>
      new URL(String(url)).hostname === "api.github.com"
        ? Response.json(
            { sha: main },
            { headers: { date: "Sat, 19 Dec 2026 10:00:00 GMT" } },
          )
        : Response.json({ analyses }),
  };
  const select = (id = taskId) =>
    baseFor({ ...files, taskId: id, prefix: `tasks/${id}` }, plan, svc, signal);
  try {
    expect(await select()).toBeNull();
    await store.append({
      actor: "merge",
      event: "merging.stopped",
      data: { reason: "main_analysis_timeout" },
    });
    expect.soft(await select()).toBe(newest);
    expect(
      await pinRetry(
        { ...files, prefix: "tasks/abcdef012345", taskId: "abcdef012345" },
        plan,
        svc,
        signal,
      ),
    ).toBe(false);
    analyses.unshift({
      key: "main",
      revision: main,
      date: "2026-12-19T11:00:00+0000",
    });
    expect(await select("abcdef012345")).toBe(main);
    analyses = [];
    expect(await select("abcdef012346")).toBeNull();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("archives a moved-base attempt once, never follows a retry symlink, and fetches only the pinned fork", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-base-"));
  const runId = "20261220T223000-abcd";
  const taskId = "123456789abc";
  const dir = join(root, runId);
  const prefix = `tasks/${taskId}`;
  const store = await openRunStore({
    runDir: dir,
    runId,
    launch: { stdin_closed: true },
  });
  const files = { dir, prefix, runId, taskId, store };
  try {
    const fork = "fixture-owner/arrow";
    const plan = {
      config: {
        clone: join(root, "clone"),
        "sandbox-root": join(root, "sandbox"),
        "project-key": "fixture-owner_arrow",
        fork,
        git: "/stand-in/git",
      },
    } as NightPlan;
    const fixture = JSON.parse(
      await readFile(
        new URL("./fixtures/services/sonar-analyses.json", import.meta.url),
        "utf8",
      ),
    );
    const old = fixture.analyses[1].revision as string;
    const updated = fixture.analyses[0].revision as string;
    let serviceSha = old;
    let analysisSha = old;
    let fetched = false;
    let cloneHasBase = true;
    const fetcher: typeof fetch = async (url) => {
      const target = new URL(String(url));
      if (target.hostname === "api.github.com") {
        expect(target.pathname).toBe(`/repos/${fork}/commits/master`);
        return Response.json(
          { sha: serviceSha },
          { headers: { date: "Sat, 19 Dec 2026 10:00:00 GMT" } },
        );
      }
      return Response.json({
        analyses: [{ ...fixture.analyses[0], revision: analysisSha }],
      });
    };
    const sourceExec = vi.fn<SourceExec>(async (program, args, opts) => {
      expect(program).toBe("/stand-in/git");
      expect(opts.env).toMatchObject({
        GIT_ALLOW_PROTOCOL: "https",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_GLOBAL: "/dev/null",
      });
      if (args.includes("fetch")) {
        expect(args).toContain(`https://github.com/${fork}.git`);
        expect(args).toContain("refs/heads/master");
        expect(args).toContain("http.followRedirects=false");
        fetched = true;
      }
    });
    const signal = new AbortController().signal;
    const svc: TaskServices = {
      signal,
      fetch: fetcher,
      clock: nightClock,
      sourceExec,
      fixer: {
        git: async (args) =>
          Buffer.from(
            (args[1] === plan.config.clone ? cloneHasBase : fetched)
              ? serviceSha
              : "",
          ),
      },
    };
    analysisSha = "b".repeat(40);
    const unanalysed = {
      ...files,
      taskId: "abcdef012345",
      prefix: "tasks/abcdef012345",
    };
    expect(await baseFor(unanalysed, plan, svc, signal)).toBeNull();
    analysisSha = old;
    expect(await baseFor(files, plan, svc, signal)).toBe(old);
    expect(await sourceFor(files, plan, svc, old, signal)).toBe(
      plan.config.clone,
    );
    expect(sourceExec).not.toHaveBeenCalled();
    expect(await pinRetry(files, plan, svc, signal)).toBe(false);
    serviceSha = updated;
    expect(await pinRetry(files, plan, svc, signal)).toBe(false);
    analysisSha = updated;
    expect(await pinRetry(files, plan, svc, signal)).toBe(true);
    expect(await pinRetry(files, plan, svc, signal)).toBe(false);
    expect(await retryState(files)).toEqual({ base: updated, attempt: 2 });
    const archive = join(dir, "superseded", taskId);
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), archive);
    const cleanup = vi.fn(async () => {});
    await expect(applyRetry(files, cleanup)).rejects.toThrow(
      "Unsafe retry archive",
    );
    await rm(archive);
    await applyRetry(files, cleanup);
    await applyRetry(files, cleanup);
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await readJob(files)).state.attempt).toBe(2);
    expect(
      JSON.parse(await readFile(join(archive, "night-base.json"), "utf8")),
    ).toBe(old);
    expect(await baseFor(files, plan, svc, signal)).toBe(updated);
    cloneHasBase = false;
    const privateRepo = await sourceFor(files, plan, svc, updated, signal);
    expect(privateRepo).toBe(join(root, "sandbox", `${runId}-${taskId}.git`));
    expect(sourceExec).toHaveBeenCalledTimes(2);
    const initOnly = vi.fn<SourceExec>(async () => {});
    const missing = {
      ...svc,
      sourceExec: initOnly,
      fixer: { git: async () => Buffer.alloc(0) },
    };
    await expect(
      sourceFor(files, plan, missing, updated, signal),
    ).rejects.toThrow("Pinned base is not available in the fork");
    expect(initOnly).toHaveBeenCalledTimes(2);
    const reused = vi.fn<SourceExec>(async () => {});
    await expect(
      sourceFor(files, plan, { ...svc, sourceExec: reused }, updated, signal),
    ).resolves.toBe(privateRepo);
    expect(reused).toHaveBeenCalledOnce();
    await store.writeArtifact(`superseded/${taskId}.json`, {
      base: updated,
      attempt: 1,
    });
    await expect(retryState(files)).rejects.toThrow(
      "Invalid base-retry intent",
    );
    await store.writeArtifact(`${prefix}/night-base.json`, "bad sha");
    await expect(baseFor(files, plan, svc, signal)).rejects.toThrow(
      "Invalid pinned task base",
    );
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

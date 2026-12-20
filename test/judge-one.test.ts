import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { judgeOneCommand, judgeTask } from "../src/tools/judge-one.js";
import { openRunStore } from "../src/store/run-store.js";
import { canonicalJson } from "../src/store/canonical-json.js";
import { guardedStep, readIntent } from "../src/tools/artifacts.js";
import { record, text } from "../src/gatekeeper/schema.js";
import { verifyRun } from "../src/store/verify.js";
import { cloudPrAnalysis } from "../src/store/sonar-pr-identity.js";
import { type Execute } from "../src/tools/github.js";
import { createSonar } from "../src/tools/sonar-check.js";
import { h09Policy } from "../src/gatekeeper/fuzz.js";

const fixtures = new URL("./fixtures/", import.meta.url);
const github = async (name: string) =>
  JSON.parse(
    await readFile(new URL(`services/${name}.json`, fixtures), "utf8"),
  );
const taskId = h09Policy.taskId;
const base = "2224255c4acc594d734cef0bbc83360452a67983";
const when = "2026-12-19T10:00:00Z";

describe("WP6 judge and verifier", () => {
  it("leaves unfinished P8 tasks queued, and runs the refusal CLI without network or a worktree leak", async () => {
    const root = await mkdtemp(join(tmpdir(), "wp6-command-"));
    const dir = join(root, "run");
    const work = join(root, "work");
    const prefix = `tasks/${taskId}`;
    const runId = "20261219T151154-1bb2";
    const folder = join(work, `${runId}-${taskId}`);
    const args = [
      "--queue",
      dir,
      "--task",
      taskId,
      "--mode",
      "watch",
      "--project-key",
      h09Policy.project,
      "--work-root",
      work,
      "--gh",
      join(root, "gh-stand-in"),
    ];
    const lines: string[] = [];
    const output = (line: string) => {
      lines.push(line);
    };
    try {
      await mkdir(join(dir, prefix), { recursive: true });
      await mkdir(folder, { recursive: true });
      await mkdir(`${folder}.git`);
      const store = await openRunStore({
        runDir: dir,
        runId,
        launch: {
          fork: h09Policy.fork,
          branch: "master",
          main_start_sha: base,
          mode: "watch",
          stdin_closed: true,
        },
      });
      try {
        await store.append({
          event: "queue.ready",
          actor: "picker",
          data: {
            task_ids: [taskId],
            first_five: [taskId],
            merge_count: 1,
            report_count: 0,
          },
        });
        const ctx = { ...h09Policy, runId, mode: "watch" };
        const files = { dir, prefix, runId, taskId, store };
        const shape = record({ payload: text });
        const write = async () => ({ payload: "wp6 proof" });
        const path = join(dir, prefix, "proof.json");
        await guardedStep(
          files,
          ctx,
          "P5",
          "proof.json",
          { revision: 1 },
          shape,
          write,
        );
        await expect(
          guardedStep(
            files,
            ctx,
            "P5",
            "proof.json",
            { revision: 2 },
            shape,
            write,
          ),
        ).rejects.toThrow("inputs changed");
        await writeFile(path, '{"payload":"one","payload":"two"}\n');
        await expect(readIntent(files, "proof.json", shape)).rejects.toThrow(
          "intent encoding",
        );
        await rm(path);
        await expect(
          guardedStep(
            files,
            ctx,
            "P5",
            "proof.json",
            { revision: 1 },
            shape,
            write,
          ),
        ).rejects.toThrow("step is missing");
      } finally {
        await store.close();
      }
      expect(await judgeOneCommand(args, output)).toBe(1);
      await expect(
        readFile(join(dir, prefix, "14-verdict.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await cp(
        fileURLToPath(new URL("evidence/C19/", fixtures)),
        join(dir, prefix),
        { recursive: true },
      );
      expect(
        await judgeOneCommand(
          [...args, "--git", "/does/not/exist/git"],
          output,
        ),
      ).toBe(1);
      expect(lines.at(-1)).toBe("REFUSED R19_INCOMPLETE_FIX");
      const saved = JSON.parse(
        await readFile(join(dir, prefix, "14-verdict.json"), "utf8"),
      );
      expect(saved.output.attempts).toBe(1);
      expect(saved.output.model_requests).toBeNull();
      await expect(access(folder)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(`${folder}.git`)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await judgeOneCommand(args, output)).toBe(1);
      expect(lines.at(-1)).toBe("REFUSED R19_INCOMPLETE_FIX");
      const verdictFile = join(dir, prefix, "14-verdict.json");
      await rm(verdictFile);
      expect(await judgeOneCommand(args, output)).toBe(1);
      expect(lines.at(-1)).not.toContain("REFUSED");
      await writeFile(
        verdictFile,
        `${canonicalJson({ ...saved, output: { ...saved.output, verdict: "WOULD_MERGE" } })}\n`,
      );
      expect(await judgeOneCommand(args, output)).toBe(1);
      expect(lines.at(-1)).not.toContain("WOULD_MERGE");
      await writeFile(verdictFile, `${canonicalJson(saved)}\n`);
      const incorrect = [...args];
      incorrect[5] = "merge";
      expect(await judgeOneCommand(incorrect, output)).toBe(1);
      incorrect[5] = "watch";
      incorrect[3] = "0123456789ab";
      expect(await judgeOneCommand(incorrect, output)).toBe(1);
      incorrect[3] = taskId;
      incorrect[9] = dir;
      expect(await judgeOneCommand(incorrect, output)).toBe(1);
      expect(await judgeOneCommand([...args, "--task", taskId], output)).toBe(
        2,
      );
      expect(
        await judgeOneCommand(
          ["--queue", join(root, "missing"), ...args.slice(2)],
          output,
        ),
      ).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each([
    ["merge", "H09", "MERGED", "normal"],
    ["merge", "H09", "MERGED", "sonar-pending-first"],
    ["watch", "H09", "WOULD_MERGE", "normal"],
    ["merge", "C19", "REFUSED", "normal"],
    ["watch", "H09", "REFUSED", "bad-gate"],
    ["merge", "H09", "REFUSED", "bad-gate"],
    ["watch", "H09", "REFUSED", "close-lie"],
    ["merge", "H09", "REFUSED", "early-base-moved"],
    ["watch", "H09", "REFUSED", "early-base-moved"],
    ["merge", "H09", "REFUSED", "night-base-retry"],
    ["merge", "H09", "REFUSED", "night-cancel-create"],
    ["merge", "H09", "REFUSED", "night-cancel-squash"],
    ["merge", "H09", "MERGED", "night-confirm-deadline"],
    ["merge", "H09", "REFUSED", "late-base-moved"],
    ["merge", "H09", "REFUSED", "post-gate-stale"],
    ["watch", "H09", "REFUSED", "sonar-timeout"],
    ["watch", "H09", "REFUSED", "sonar-bad"],
    ["merge", "H09", "REFUSED", "bad-squash"],
    ["merge", "H09", "REFUSED", "coauthored-squash"],
    ["merge", "H09", "MERGED", "confirmed-after-hold"],
    ["merge", "H09", "MERGED", "main-timeout"],
    ["merge", "H09", "MERGED", "intake-missing-page"],
    ["merge", "H09", "MERGED", "merge-retry"],
    ["watch", "H09", "WOULD_MERGE", "create-retry"],
    ["merge", "H09", "WOULD_MERGE", "run-stopped"],
    ["merge", "H09", "WOULD_MERGE", "run-stopped-base-moved"],
    ["merge", "H09", "MERGED", "confirm-retry"],
    ["watch", "H09", "REFUSED", "close-lost-response"],
    ["merge", "H09", "MERGED", "merge-result-retry"],
    ["watch", "H09", "REFUSED", "closed-before-comment"],
    ["watch", "H09", "REFUSED", "conflicting-comment"],
    ["watch", "H09", "REFUSED", "comment-not-visible"],
    ["watch", "H09", "REFUSED", "stale-pr-intent"],
    ["watch", "H09", "REFUSED", "changed-pr"],
  ] as const)(
    "runs %s on %s (%s: %s) through the real store",
    async (mode, name, verdict, scenario) => {
      const dir = await mkdtemp(join(tmpdir(), "hg-judge-"));
      const prefix = `tasks/${taskId}`;
      const task = join(dir, prefix);
      const intakeDir = join(dir, "01-intake");
      await mkdir(intakeDir, { recursive: true });
      for (const [source, target] of [
        ["issues-p1.json", "page-001.json"],
        ["profiles.json", "profile.json"],
        ["analyses.json", "analysis.json"],
        ["branches.json", "branches.json"],
      ])
        await cp(new URL(`sonar/${source}`, fixtures), join(intakeDir, target));
      const repository = join(dir, "mock-worktree.git");
      await mkdir(task, { recursive: true });
      await mkdir(join(repository, "objects"), { recursive: true });
      await cp(fileURLToPath(new URL(`evidence/${name}/`, fixtures)), task, {
        recursive: true,
      });
      if (scenario === "intake-missing-page")
        await rm(join(intakeDir, "page-001.json"));
      const ir = JSON.parse(
        await readFile(join(task, "04-ir.json"), "utf8"),
      ).output;
      const patch = JSON.parse(
        await readFile(join(task, "07-patch.json"), "utf8"),
      ).output;
      const ctx = { ...h09Policy, runId: ir.run_id, mode };
      const recorded = await github("gh-pr-closed");
      const ref = await github("gh-ref-master");
      const merge = await github("gh-merge-commit");
      const analysis = (await github("sonar-analyses")).analyses[0];
      const prList = await github("sonar-pr-list-arrow");
      const pendingPrList = await github("sonar-pr-list-pending");
      pendingPrList.pullRequests[0].key = prList.pullRequests[0].key;
      const fixed = await github("sonar-issue-fixed");
      const empty = await github("sonar-pr-issues-none");
      const gate = await github("sonar-gate-ok");
      const remote = {
        pr: false,
        merged: false,
        creates: 0,
        merges: 0,
        closes: 0,
        mainReads: 0,
        failedWrite: false,
        hidden: false,
        comments: [] as Array<{ body: string }>,
      };
      const shutdown = new AbortController();
      const argsValue = (args: string[], flag: string) =>
        args[args.indexOf(flag) + 1]!;
      const execute: Execute = async (_program, args) => {
        let value;
        if (
          args.includes("git/ref/heads/master") ||
          args.some((arg) => arg.endsWith("/git/ref/heads/master"))
        ) {
          remote.mainReads += 1;
          const duringMerge = remote.mainReads === 3;
          if (duringMerge && scenario === "night-cancel-squash")
            shutdown.abort(new Error("fixture shutdown"));
          if (duringMerge && scenario === "post-gate-stale")
            await writeFile(join(task, "07-patch.diff"), "stale after gate");
          const moved =
            scenario === "early-base-moved" ||
            scenario === "run-stopped-base-moved" ||
            scenario === "night-base-retry" ||
            (duringMerge && scenario === "late-base-moved");
          value = {
            ...ref,
            object: {
              ...ref.object,
              sha: remote.merged || moved ? merge.sha : base,
            },
          };
        } else if (args.includes("push")) {
          if (scenario === "night-cancel-create")
            shutdown.abort(new Error("fixture shutdown"));
          value = {};
        } else if (args[1] === "list") {
          value = remote.pr && !remote.hidden ? [recorded] : [];
          remote.hidden = false;
        } else if (args[1] === "view") {
          const state =
            scenario === "closed-before-comment" ? "CLOSED" : recorded.state;
          const marker = `<!-- honest-green:${ctx.runId}:${taskId}:refused -->`;
          const comments =
            scenario === "conflicting-comment"
              ? [{ body: `Unexpected reason\n${marker}` }]
              : remote.comments;
          value = { ...recorded, state, comments };
        } else if (args[1] === "comment") {
          if (scenario !== "comment-not-visible")
            remote.comments.push({ body: argsValue(args, "--body") });
          value = {};
        } else if (args[1] === "close") {
          remote.closes += 1;
          if (scenario !== "close-lie" || remote.closes === 2)
            recorded.state = "CLOSED";
          if (scenario === "close-lost-response")
            throw new Error("Close accepted with lost response");
          value = {};
        } else if (args[1] === "create") {
          remote.creates += 1;
          remote.pr = true;
          remote.hidden =
            scenario === "create-retry" || scenario === "stale-pr-intent";
          Object.assign(recorded, {
            state: "OPEN",
            headRefName: argsValue(args, "--head"),
            headRefOid: patch.head_sha,
            title: argsValue(args, "--title"),
            body: argsValue(args, "--body"),
            createdAt: when,
          });
          if (scenario === "changed-pr") recorded.title = "Unrelated PR";
          Object.assign(prList.pullRequests[0], {
            branch: recorded.headRefName,
            analysisDate: when.replace("Z", "+0000"),
            commit: { ...prList.pullRequests[0].commit, sha: patch.head_sha },
          });
          value = recorded;
        } else if (args[1] === "merge") {
          if (scenario === "merge-retry" && !remote.failedWrite) {
            remote.failedWrite = true;
            throw new Error("Lost call before GitHub accepted it");
          }
          remote.merges += 1;
          remote.merged = true;
          expect(argsValue(args, "--match-head-commit")).toBe(patch.head_sha);
          Object.assign(recorded, {
            state: "MERGED",
            mergeCommit: { oid: merge.sha },
            mergedAt: when,
          });
          if (scenario !== "bad-squash")
            Object.assign(merge, {
              message: `${argsValue(args, "--subject")}\n\n${argsValue(args, "--body")}${scenario === "coauthored-squash" ? "\nCo-Authored-By: Someone <someone@example.com>" : ""}`,
              parents: [base],
            });
          value = recorded;
        } else if (
          args.some((arg) => arg.endsWith(`/git/commits/${merge.sha}`))
        )
          value = merge;
        else throw new Error("Unknown stand-in request");
        return { code: 0, stdout: JSON.stringify(value), stderr: "" };
      };
      let prListReads = 0;
      const sonar = createSonar(ctx.project, async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/list")) {
          if (scenario === "sonar-timeout")
            return Response.json({ pullRequests: [] });
          if (scenario === "sonar-bad")
            return new Response('{"pullRequests":[],"pullRequests":[]}');
          if (scenario === "sonar-pending-first" && prListReads++ === 0)
            return Response.json(pendingPrList);
          return Response.json(prList);
        }
        if (url.pathname.endsWith("/project_status")) {
          if (
            [
              "bad-gate",
              "close-lie",
              "close-lost-response",
              "closed-before-comment",
              "conflicting-comment",
              "comment-not-visible",
            ].includes(scenario)
          )
            return Response.json({
              projectStatus: { ...gate.projectStatus, status: "ERROR" },
            });
          return Response.json(gate);
        }
        if (url.pathname.endsWith("/project_analyses/search")) {
          if (
            scenario === "main-timeout" ||
            scenario === "night-confirm-deadline" ||
            (["confirmed-after-hold", "confirm-retry"].includes(scenario) &&
              now < Date.parse(when) + 20 * 60_000)
          )
            return Response.json({ analyses: [] });
          return Response.json({
            analyses: [{ ...analysis, date: when.replace("Z", "+0000") }],
          });
        }
        if (url.searchParams.has("issues")) {
          return Response.json({
            ...fixed,
            issues: [
              {
                ...fixed.issues[0],
                key: ir.issue.issue_key,
                project: ctx.project,
              },
            ],
          });
        }
        if (url.pathname.endsWith("/issues/search"))
          return Response.json({
            total: 0,
            p: 1,
            ps: 500,
            paging: { pageIndex: 1, pageSize: 500, total: 0 },
            issues: [],
          });
        return Response.json(empty);
      });
      let now = Date.parse(when);
      const clock = {
        now: () => now,
        sleep: async (ms: number) => {
          if (
            ![
              "sonar-timeout",
              "sonar-pending-first",
              "confirmed-after-hold",
              "main-timeout",
              "confirm-retry",
              "night-confirm-deadline",
            ].includes(scenario)
          )
            throw new Error("Unexpected sleep");
          now += ms;
        },
      };
      try {
        let confirmationInterrupted = false;
        let mergeResultInterrupted = false;
        const store = await openRunStore({
          runDir: dir,
          runId: ctx.runId,
          hooks: {
            afterPrefix(_kind, path) {
              if (
                scenario === "merge-result-retry" &&
                !mergeResultInterrupted &&
                path.endsWith("/12-merge.json.tmp")
              ) {
                mergeResultInterrupted = true;
                throw new Error(
                  "Interrupted P12 result after logging the merge",
                );
              }
              if (
                scenario === "confirm-retry" &&
                !confirmationInterrupted &&
                path.endsWith("/13-confirm.json.tmp")
              ) {
                confirmationInterrupted = true;
                throw new Error(
                  "Interrupted P13 result after persisting the intent",
                );
              }
            },
          },
          now: () => new Date(when),
          launch: {
            stdin_closed: true,
            fork: ctx.fork,
            branch: "master",
            main_start_sha: base,
            mode,
          },
        });
        try {
          await store.append({
            event: "queue.ready",
            actor: "picker",
            data: {
              task_ids: [taskId],
              first_five: [taskId],
              merge_count: 1,
              report_count: 0,
            },
          });
          if (scenario.startsWith("run-stopped"))
            await store.append({
              event: "merging.stopped",
              actor: "merge",
              data: { reason: "recorded_unconfirmed" },
            });
          const run = () =>
            judgeTask({ dir, prefix, taskId, runId: ctx.runId, store }, ctx, {
              execute,
              gh: join(dir, "gh-stand-in"),
              token: () => "test-credential-42",
              repository,
              sonar,
              clock,
              ...(scenario.startsWith("night-")
                ? { night: true, stopBeforeMutation: shutdown.signal }
                : {}),
              ...(scenario === "night-base-retry" ? { retryBase: true } : {}),
              ...(scenario === "night-confirm-deadline"
                ? { deadlineMs: Date.parse(when) + 10 * 60_000 }
                : {}),
            });
          if (
            [
              "night-base-retry",
              "night-cancel-create",
              "night-cancel-squash",
            ].includes(scenario)
          ) {
            const failures = new Map([
              ["night-base-retry", "E07_BASE_MOVED"],
              ["night-cancel-create", "fixture shutdown"],
              ["night-cancel-squash", "unresolved"],
            ]);
            await expect(run()).rejects.toThrow(failures.get(scenario));
            expect(remote.creates).toBe(
              Number(scenario === "night-cancel-squash"),
            );
            expect(remote.merges).toBe(0);
            return;
          }
          if (scenario === "close-lie") {
            await expect(run()).rejects.toThrow("not closed");
            expect(remote.comments).toHaveLength(1);
            expect(remote.closes).toBe(1);
          }
          if (scenario === "close-lost-response") {
            await expect(run()).rejects.toThrow("GitHub command failed");
            expect(remote.comments).toHaveLength(1);
            expect(remote.closes).toBe(1);
          }
          if (scenario === "merge-result-retry") {
            await expect(run()).rejects.toThrow("Interrupted P12 result");
            expect(remote.merges).toBe(1);
          }
          if (scenario === "stale-pr-intent") {
            await expect(run()).rejects.toThrow("not yet visible");
            const file = join(task, "09-pr.intent.json");
            const intent = JSON.parse(await readFile(file, "utf8"));
            intent.anchor.hash = "0".repeat(64);
            await writeFile(file, `${canonicalJson(intent)}\n`);
            await expect(run()).rejects.toThrow(
              "Missing matching PR log anchor",
            );
            expect(remote.creates).toBe(1);
            expect(remote.merges).toBe(0);
            return;
          }
          const externalFailure = new Map([
            ["closed-before-comment", "before refusal comment"],
            ["conflicting-comment", "Conflicting refusal comments"],
            ["comment-not-visible", "Refusal comment not visible"],
            ["changed-pr", "differs from durable intent"],
          ]).get(scenario);
          if (externalFailure) {
            await expect(run()).rejects.toThrow(externalFailure);
            expect(remote.closes).toBe(0);
            expect(remote.merges).toBe(0);
            return;
          }
          if (scenario === "confirm-retry") {
            await expect(run()).rejects.toThrow("Interrupted P13 result");
            expect(remote.merges).toBe(1);
          }
          if (scenario === "bad-squash" || scenario === "coauthored-squash") {
            await expect(run()).rejects.toThrow("unresolved");
            expect(remote.merges).toBe(1);
            const log = await readFile(join(dir, "events.jsonl"), "utf8");
            expect(log).toContain("unexpected_squash_commit");
            expect(log).not.toContain("task.verdict");
            return;
          }
          if (scenario === "merge-retry")
            await expect(run()).rejects.toThrow("unresolved");
          if (scenario === "create-retry")
            await expect(run()).rejects.toThrow("not yet visible");
          const result = await run();
          expect(result.verdict).toBe(verdict);
          if (scenario === "night-confirm-deadline")
            expect(result).toMatchObject({
              confirm: "unconfirmed",
              confirmation_reason: "night_deadline",
            });
          if (scenario === "run-stopped") {
            expect(result.verdict).toBe("WOULD_MERGE");
            expect(remote.merges).toBe(0);
          }
          if (scenario === "run-stopped-base-moved") {
            expect(remote.creates).toBe(1);
            expect(remote.merges).toBe(0);
            expect(remote.mainReads).toBe(0);
          }
          if (scenario === "intake-missing-page") {
            expect(result.confirm).toBe("unconfirmed");
            const log = await readFile(join(dir, "events.jsonl"), "utf8");
            expect(log).toContain("unreadable_intake");
          }
          if (
            scenario === "main-timeout" ||
            scenario === "confirmed-after-hold"
          ) {
            const log = await readFile(join(dir, "events.jsonl"), "utf8");
            expect(log).toContain("merge.hold");
            expect(log).toContain("heartbeat");
            expect(log).toContain(
              scenario === "main-timeout"
                ? "merging.stopped"
                : "merge.hold_ended",
            );
            expect(result.confirm).toBe(
              scenario === "main-timeout" ? "unconfirmed" : "confirmed",
            );
          }
          if (scenario === "early-base-moved" || scenario === "late-base-moved")
            expect(result.reasons).toEqual(["E07_BASE_MOVED"]);
          if (scenario === "post-gate-stale" || scenario === "sonar-bad")
            expect(result.reasons).toEqual(["R15_EVIDENCE_STALE"]);
          if (scenario === "sonar-timeout")
            expect(result.reasons).toEqual(["E06_SONAR_TIMEOUT"]);
          await store.append({
            event: "run.end",
            actor: "system",
            data: { main_end_sha: remote.merged ? merge.sha : base },
          });
        } finally {
          await store.close();
        }
        const noPr = name === "C19" || scenario === "early-base-moved";
        expect(remote.creates).toBe(Number(!noPr));
        expect(remote.closes).toBe(
          scenario === "close-lie" ? 2 : Number(!noPr && verdict === "REFUSED"),
        );
        if (scenario === "close-lie") expect(remote.comments).toHaveLength(1);
        if (scenario === "bad-gate")
          expect(remote.comments[0]?.body).toContain("R01_GATE_NOT_PASSED");
        expect(remote.merges).toBe(verdict === "MERGED" ? 1 : 0);
        const report = await verifyRun({
          runDir: dir,
          runId: ctx.runId,
          evidence: {
            mainCommits: async () =>
              remote.merged ? [{ sha: merge.sha, message: merge.message }] : [],
            pullRequest: async () => ({
              headSha: recorded.headRefOid,
              body: recorded.body,
              createdAt: recorded.createdAt,
              mergeSha: recorded.mergeCommit?.oid ?? null,
              mergedAt: recorded.mergedAt,
            }),
            analysis: async ({ scope }) =>
              scope === "pr"
                ? cloudPrAnalysis(prList.pullRequests[0])
                : {
                    id: analysis.key,
                    revision: analysis.revision,
                    time: when.replace("Z", "+0000"),
                  },
          },
        });
        expect(report.slice(5).map(({ id, status }) => [id, status])).toEqual([
          ["V6", "PASS"],
          ["V7", "PASS"],
          ["V8", "PASS"],
          ["V9", "PASS"],
        ]);
        if (name === "C19") {
          // Bad CLI invocations must never reach network services or edit this run.
          const messages: string[] = [];
          expect(
            await judgeOneCommand(
              ["--task", taskId, "--mode", "wrong"],
              (line) => messages.push(line),
            ),
          ).toBe(2);
          expect(messages[0]).toContain("--mode watch|merge");
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

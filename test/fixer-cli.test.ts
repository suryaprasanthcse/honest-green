import { readFileSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
  fixOne,
  fixOneArgs,
  fixOneCommand,
  type FixOneDeps,
  type FixOneOptions,
} from "../src/fixer/fix-one.js";
import { intake } from "../src/picker/intake.js";
import { dispatch } from "../src/cli.js";
import { nightCommand } from "../src/workflow/command.js";
import { readEvents } from "../src/store/events.js";
import { readdir } from "node:fs/promises";
const sample = new URL("./fixtures/sonar/", import.meta.url);
const roleFixture = (key: string): string =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/tirion/config-show/${key}.json`, import.meta.url),
      "utf8",
    ),
  ).data.value;
const roles = new Map([
  ["roles.build", roleFixture("roles.build")],
  ["roles.utility", roleFixture("roles.utility")],
  ["routing.enabled", roleFixture("routing.enabled")],
]);
const flags = [
  "--queue",
  "/run",
  "--task",
  "012345abcdef",
  "--clone",
  "/clone",
  "--work-root",
  "/work",
  "--tirion-home",
  "/night",
  "--fork",
  "owner/repo",
  "--project-key",
  "p",
];
it("requires all seven flags and rejects duplicates and invalid task keys", () => {
  expect(fixOneArgs(flags)).toMatchObject({
    task: "012345abcdef",
    queue: "/run",
    tirionHome: "/night",
  });
  for (const args of [
    flags.slice(2),
    [...flags, "--queue", "/other"],
    [...flags.slice(0, -1)],
    [...flags.slice(0, 3), "../bad", ...flags.slice(4)],
  ])
    expect(() => fixOneArgs(args)).toThrow();
});
function argsFor(options: FixOneOptions) {
  return [
    "--queue",
    options.queue,
    "--task",
    options.task,
    "--clone",
    options.clone,
    "--work-root",
    options.workRoot,
    "--tirion-home",
    options.tirionHome,
    "--fork",
    options.fork,
    "--project-key",
    options.projectKey,
  ];
}
interface Fixture {
  options: FixOneOptions;
  deps: FixOneDeps;
  dir: string;
  runId: string;
  counts: () => { launches: number; reads: number };
  raw: (value: string) => void;
}
async function withQueue(run: (fixture: Fixture) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "wp4-cli-"));
  try {
    const fork = "suryaprasanthcse/arrow";
    const projectKey = "suryaprasanthcse_arrow";
    const runId = "20261220T001000-a111";
    const from = join(dir, "source");
    const queue = join(dir, runId);
    const clone = join(dir, "clone");
    const tirionHome = join(dir, "night");
    const workRoot = join(dir, "work");
    for (const path of [from, clone, tirionHome]) await mkdir(path);
    for (const [name, fixture] of Object.entries({
      "page-001.json": "issues-p1.json",
      "profile.json": "profiles.json",
      "analysis.json": "analyses.json",
      "branches.json": "branches.json",
    }))
      await copyFile(new URL(fixture, sample), join(from, name));
    const saved = await intake({
      runId,
      fork,
      projectKey,
      from,
      runDir: queue,
      stdinClosed: true,
    });
    const selected = saved.queue.find(({ rule }) => rule !== "python:S1192")!;
    const issue = JSON.parse(
      await readFile(join(from, "page-001.json"), "utf8"),
    ).issues.find((value: { key: string }) => value.key === selected.issue_key);
    let launches = 0;
    let reads = 0;
    let raw = `:100644 100644 abc def M\0${selected.file}\0`;
    const deps: FixOneDeps = {
      git: async (args) => {
        if (args.includes("init")) await mkdir(args.at(-1)!);
        if (args.includes("worktree")) {
          const folder = args.at(-2)!;
          await mkdir(folder);
          const repo = args[args.indexOf("--git-dir") + 1]!;
          await writeFile(
            join(folder, ".git"),
            `gitdir: ${join(repo, "worktrees", folder.split("/").at(-1)!)}\n`,
          );
        }
        if (args.includes("rev-parse")) return Buffer.from(saved.analysisSha);
        if (args.includes("show")) return Buffer.from("x = 1\n".repeat(3000));
        if (args.includes("--raw")) return Buffer.from(raw);
        if (args.includes("--binary"))
          return Buffer.from("@@ -1 +1 @@\n-x = 1\n+x = 2\n");
        if (args.includes("write-tree") || args.includes("commit-tree"))
          return Buffer.from("a".repeat(40));
        return Buffer.alloc(0);
      },
      identity: async () => ({
        name: "Local Test",
        email: "local@example.invalid",
      }),
      freshIssue: async () => {
        reads++;
        return { issues: [issue] };
      },
      program: process.execPath,
      configCommand: async (args) =>
        JSON.stringify({
          data: {
            field: args[2],
            value: roles.get(args[2]!),
          },
        }),
      execute: async (options) => {
        launches++;
        expect(options.prompt.toString()).toContain("<issue_data>");
        return {
          exitCode: 0,
          signal: null,
          stdout: Buffer.from("raw\n"),
          stderr: Buffer.alloc(0),
        };
      },
    };
    const options = {
      queue,
      task: selected.task_id,
      clone,
      workRoot,
      tirionHome,
      fork,
      projectKey,
    };
    await run({
      options,
      deps,
      dir,
      runId,
      counts: () => ({ launches, reads }),
      raw: (value) => {
        raw = value;
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
it("runs the real night command on saved intake and closes a P7 refusal without starting Witness or GitHub mutations", async () => {
  await withQueue(async ({ options, deps, dir, counts, raw }) => {
    raw(":100644 100644 abc def M\0unrelated.py\0");
    const runs = join(dir, "runs");
    const args = [
      "--mode",
      "watch",
      "--hours",
      "0.35",
      "--max-tasks",
      "1",
      "--left-5h",
      "20",
      "--left-week",
      "50",
      "--confirm-no-credits",
      "--runs-root",
      runs,
      "--clone",
      options.clone,
      "--work-root",
      options.workRoot,
      "--sandbox-root",
      join(dir, "sandbox"),
      "--tirion-home",
      options.tirionHome,
      "--fork",
      options.fork,
      "--project-key",
      options.projectKey,
      "--from",
      join(options.queue, "01-intake"),
    ];
    const queue = JSON.parse(
      await readFile(join(options.queue, "03-queue.json"), "utf8"),
    );
    const wanted = queue.find(
      (item: { task_id: string }) => item.task_id === options.task,
    );
    args.push("--only-rule", wanted.rule);
    const meta = JSON.parse(
      await readFile(join(options.queue, "01-intake/meta.json"), "utf8"),
    );
    const analysis = JSON.parse(
      await readFile(join(options.queue, "01-intake/analysis.json"), "utf8"),
    );
    let now = Date.parse("2026-12-20T01:00:00Z");
    const clock = {
      now: () => now,
      sleep: async (ms: number, signal?: AbortSignal) => {
        if (ms === 21 * 60_000) {
          now += ms;
          return;
        }
        if (signal && !signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    };
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "api.github.com")
        return Response.json(
          { sha: meta.output.analysis_sha },
          { headers: { date: new Date(now).toUTCString() } },
        );
      if (url.pathname === "/api/project_analyses/search")
        return Response.json(analysis);
      throw new Error("No other service reads or any writes expected");
    };
    const logs: string[] = [];
    const code = await nightCommand("run", args, (line) => logs.push(line), {
      clock,
      fetch: fetcher,
      disk: async () => 12 * 1024 ** 3,
      taskServices: { fixer: deps },
    });
    expect(code, logs.join("\n")).toBe(0);
    const [runId] = await readdir(runs);
    const { events } = await readEvents(join(runs, runId!, "events.jsonl"));
    expect(counts()).toEqual({ launches: 1, reads: 1 });
    expect(
      events.filter(({ event }) => event === "task.verdict"),
    ).toMatchObject([
      { data: { verdict: "REFUSED", reasons: ["R08_UNRELATED_FILE"] } },
    ]);
    expect(events.some(({ step }) => step === "P8" || step === "P9")).toBe(
      false,
    );
    expect(events.at(-1)?.event).toBe("run.end");
    expect(await readdir(options.workRoot)).toEqual([]);
  });
});

it("runs P4–P7 on a saved queue without network, and reuses a finished patch", async () => {
  await withQueue(async ({ options, deps, dir, counts }) => {
    const { clone, queue, task } = options;
    const lines: string[] = [];
    expect(
      await dispatch(
        ["fix-one", ...argsFor(options)],
        (line) => lines.push(line),
        { fixOneOptions: deps },
      ),
    ).toBe(0);
    expect(lines).toEqual([`captured ${"a".repeat(40)}`]);
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    expect(counts()).toEqual({ launches: 1, reads: 1 });
    expect(
      await readFile(
        join(queue, "tasks", task, "06-fix/attempt-1/launch-1/events.jsonl"),
        "utf8",
      ),
    ).toBe("raw\n");
    await expect(
      readFile(join(queue, "tasks", task, "14-verdict.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(clone, ".git"));
    await mkdir(join(clone, "nested"));
    const alternate = join(dir, "link");
    await symlink(join(clone, "nested"), alternate);
    await expect(
      fixOne({ ...options, tirionHome: alternate }, deps),
    ).rejects.toThrow(/inside a Git repository/);
  });
});

it("spends the second fresh attempt after losing the tree and a torn P7 envelope", async () => {
  await withQueue(async ({ options, deps, runId, counts }) => {
    const taskDir = join(options.queue, "tasks", options.task);
    const treeDir = join(options.workRoot, `${runId}-${options.task}`);
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    await rm(treeDir, { recursive: true });
    await writeFile(join(taskDir, "07-patch.json"), "{");
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    expect(counts()).toEqual({ launches: 2, reads: 1 });
    await rm(treeDir, { recursive: true });
    await rm(join(taskDir, "07-patch.json"));
    expect(await fixOne(options, deps)).toEqual({
      kind: "error",
      codes: ["E03_FIXER_FAILED"],
    });
    expect(counts().launches).toBe(2);
  });
});
it("reports E08, patch refusals, and a broken flags invocation without a verdict", async () => {
  await withQueue(async ({ options, deps, counts }) => {
    expect(
      await fixOne(options, {
        ...deps,
        freshIssue: async () => ({ issues: [] }),
      }),
    ).toEqual({ kind: "refused", codes: ["E08_ISSUE_GONE"] });
    expect(counts().launches).toBe(0);
    const output: string[] = [];
    const args = argsFor(options);
    expect(
      await fixOneCommand(args, (line) => output.push(line), {
        ...deps,
        execute: async () => ({
          exitCode: 2,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
        }),
      }),
    ).toBe(2);
    expect(output).toEqual(["error: TIRION_FLAGS"]);
  });
  await withQueue(async ({ options, deps, raw }) => {
    raw("");
    expect(await fixOne(options, deps)).toEqual({
      kind: "refused",
      codes: ["R16_EMPTY_PATCH"],
    });
    expect(await fixOne(options, deps)).toEqual({
      kind: "refused",
      codes: ["R16_EMPTY_PATCH"],
    });
  });
});
it("reports interruption and rejects an edited worktree with a CANNOT_FIX answer", async () => {
  await withQueue(async ({ options, deps }) => {
    const lines: string[] = [];
    const status = await fixOneCommand(
      argsFor(options),
      (line) => lines.push(line),
      { ...deps, signal: AbortSignal.abort() },
    );
    expect(status).toBe(1);
    expect(lines).toEqual(["interrupted: rerun fix-one to resume"]);
    deps.execute = async () => ({
      exitCode: 0,
      signal: null,
      stdout: Buffer.from(
        '{"type":"completed","data":{"text":"CANNOT_FIX: claim despite edits"}}\n',
      ),
      stderr: Buffer.alloc(0),
    });
    expect(await fixOne(options, deps)).toEqual({
      kind: "error",
      codes: ["E03_FIXER_FAILED"],
    });
  });
});
it("refuses Git metadata edits before writing a target commit", async () => {
  await withQueue(async ({ options, deps, runId }) => {
    const folder = join(options.workRoot, `${runId}-${options.task}`);
    const execute = deps.execute!;
    deps.execute = async (input) => {
      const result = await execute(input);
      await writeFile(join(folder, ".git"), "gitdir: /outside\n");
      return result;
    };
    expect(await fixOne(options, deps)).toEqual({
      kind: "refused",
      codes: ["R08_UNRELATED_FILE"],
    });
  });
});
it("validates queue and intake artifacts before offering a model invocation", async () => {
  await withQueue(async ({ options, deps, counts }) => {
    await expect(
      fixOne({ ...options, projectKey: "wrong-project" }, deps),
    ).rejects.toThrow(/not in the saved queue/);
    await expect(
      fixOne({ ...options, task: "aaa000aaa000" }, deps),
    ).rejects.toThrow(/not in the saved queue/);
    await expect(
      readFile(join(options.queue, "run.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const meta = join(options.queue, "01-intake/meta.json");
    const saved = JSON.parse(await readFile(meta, "utf8"));
    for (const patch of [
      { step: "P3" },
      { status: "pending" },
      { output: { analysis_sha: null } },
      { output: { analysis_sha: "not-a-commit" } },
    ]) {
      await writeFile(meta, JSON.stringify({ ...saved, ...patch }));
      await expect(fixOne(options, deps)).rejects.toThrow(/P1 analysis/);
    }
    await writeFile(meta, JSON.stringify(saved));
    const canonical = join(options.queue, "02-canonical.jsonl");
    await writeFile(canonical, '{"issue_key":"different"}\n');
    await expect(fixOne(options, deps)).rejects.toThrow(
      /saved canonical issue/,
    );
    expect(counts()).toEqual({ launches: 0, reads: 0 });
  });
});
it("dispatches the real Sonar client against an injected fetch, and rejects captured patch drift", async () => {
  await withQueue(async ({ options, deps, counts }) => {
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe("https://sonarcloud.io");
      expect(url.pathname).toBe("/api/issues/search");
      expect(init.method).toBe("GET");
      return new Response(
        JSON.stringify(await deps.freshIssue!(url.searchParams.get("issues")!)),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const { freshIssue, ...defaultDeps } = deps;
      expect(freshIssue).toBeTypeOf("function");
      expect(await fixOne(options, defaultDeps)).toMatchObject({
        kind: "captured",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const file = join(options.queue, "tasks", options.task, "07-patch.diff");
      await writeFile(file, "tampered");
      await expect(fixOne(options, defaultDeps)).rejects.toThrow(/P7 hash/);
      expect(counts().launches).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
it("revalidates malformed step payloads without spending another model attempt", async () => {
  await withQueue(async ({ options, deps, counts }) => {
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    const folder = join(options.queue, "tasks", options.task);
    for (const [name, field, value] of [
      ["04-ir.json", "schema", "unknown"],
      ["04-ir.json", "task_id", "wrong"],
      ["04-ir.json", "run_id", "wrong"],
      ["04-ir.json", "repo", { base_sha: "x" }],
      ["04-ir.json", "target", { windows: null }],
      ["05-prompt.json", "sha256", "wrong"],
      ["05-prompt.json", "template_version", "unknown"],
      ["06-fix.json", "attempt", 9],
      ["06-fix.json", "finishedAt", "bad"],
      ["07-patch.json", "head_sha", "wrong"],
    ] as const) {
      const path = join(folder, name);
      const envelope = JSON.parse(await readFile(path, "utf8"));
      envelope.output[field] = value;
      await writeFile(path, JSON.stringify(envelope));
      expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    }
    expect(counts().launches).toBe(1);
  });
});
it("rejects drift, pins projections, and restores a missing prompt", async () => {
  await withQueue(async ({ options, deps, dir }) => {
    await expect(
      fixOne({ ...options, workRoot: options.queue }, deps),
    ).rejects.toThrow(/separate/);
    await expect(
      fixOne({ ...options, queue: options.clone }, deps),
    ).rejects.toThrow();
    await expect(
      fixOne(options, { ...deps, program: "tirion" }),
    ).rejects.toThrow(/absolute/);
    await expect(
      fixOne(options, { ...deps, configCommand: async () => "{}" }),
    ).rejects.toThrow(/roles.build/);
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    const folder = join(options.queue, "tasks", options.task);
    await rm(join(folder, "05-prompt.md"));
    expect(await fixOne(options, deps)).toMatchObject({ kind: "captured" });
    await writeFile(join(folder, "05-prompt.md"), "tampered");
    await expect(fixOne(options, deps)).rejects.toThrow(/P5 hash/);
    const home = join(dir, "another-night");
    await mkdir(home);
    await expect(
      fixOne({ ...options, tirionHome: home }, deps),
    ).rejects.toThrow(/pinned run/);
  });
});

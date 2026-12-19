import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";

const source = new URL("../../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(source) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    )
      return next(specifier.replace(/\.js$/u, ".ts"), context);
    return next(specifier, context);
  },
});
const { runNight } = await import("../../src/workflow/run.ts");
const { runTaskWorkflow } = await import("../../src/workflow/task.ts");
const { verifyRun } = await import("../../src/store/verify.ts");
const { readEvents } = await import("../../src/store/events.ts");
const { cloudPrAnalysis } =
  await import("../../src/store/sonar-pr-identity.ts");
const { runJob, readJob } = await import("../../src/fixer/job.ts");
const { step } = await import("../../src/fixer/files.ts");
const { stopOrphan } = await import("../../src/fixer/process.ts");
const { readProcessIdentity } =
  await import("../../src/store/process-identity.ts");
const { loadFixerConfig } = await import("../../src/fixer/provider.ts");
const { writeVerdict, publishVerdict } =
  await import("../../src/tools/verdict.ts");
const { Buffer } = await import("node:buffer");
const { AbortController, console } = globalThis;

const runId = "20261219T151153-a520";
const taskId = "a3a12c09fa38";
const fork = "suryaprasanthcse/arrow";
const project = "suryaprasanthcse_arrow";
const instant = "2026-12-19T10:00:00Z";
const startedMs = Date.parse(instant);
const durationMs = 20 * 60_000 + 1;
const disk = async () => 12 * 1024 ** 3;
const load = async (file) => JSON.parse(await readFile(file, "utf8"));
const service = (name) =>
  load(new URL(`./services/${name}.json`, import.meta.url));
const worker = fileURLToPath(import.meta.url);
const token = "fixture-credential-42";
const credentials = () => ({
  secrets: { GITHUB_TOKEN_FORK: token },
  knownValues: [token],
});
const where = (root) => join(root, runId);
const taskFolder = (root) => join(where(root), "tasks", taskId);
const identityPath = (root) =>
  join(taskFolder(root), "06-fix/attempt-1/launch-1/process.json");
const githubState = (root) => load(join(where(root), "github.json"));
const evidenceDir = new URL("./evidence/H09/", import.meta.url);
const patch = (await load(new URL("07-patch.json", evidenceDir))).output;
const ir = (await load(new URL("04-ir.json", evidenceDir))).output;
const date = instant.replace("Z", "+0000");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function seed(root, point) {
  const dir = where(root);
  for (const name of ["clone", "work", "sandbox", "tirion-home"])
    await mkdir(join(root, name));
  await mkdir(taskFolder(root), { recursive: true });
  if (point !== "KP1")
    await cp(evidenceDir, taskFolder(root), { recursive: true });
  await mkdir(join(root, "work", `${runId}-${taskId}.git`, "objects"), {
    recursive: true,
  });
  const source = `#!${process.execPath}\nimport ${JSON.stringify(new URL("./wp6-gh.mjs", import.meta.url).href)};\n`;
  for (const name of ["gh", "git"])
    await writeFile(join(dir, name), source, { mode: 0o700 });
  await writeFile(
    join(dir, "github.json"),
    JSON.stringify({
      kill: point === "KP4" ? "create" : point === "KP5" ? "merge" : null,
      creates: 0,
      merges: 0,
      pushes: 0,
      calls: [],
    }),
  );
  const intakeDir = join(dir, "01-intake");
  await mkdir(intakeDir);
  for (const [name, target] of [
    ["issues-p1", "page-001"],
    ["profiles", "profile"],
    ["analyses", "analysis"],
    ["branches", "branches"],
  ]) {
    await cp(
      new URL(`./sonar/${name}.json`, import.meta.url),
      join(intakeDir, `${target}.json`),
    );
  }
}
async function sonarqubePr() {
  const raw = await service("sonar-pr-list-arrow");
  const [row] = raw.pullRequests;
  row.commit.sha = patch.head_sha;
  row.branch = `hg/${runId.slice(-4)}/${taskId}`;
  row.analysisDate = date;
  return raw;
}
async function mainAnalysis() {
  const [analysis] = (await service("sonar-analyses")).analyses;
  return { ...analysis, date };
}
function services(root) {
  const { Response } = globalThis;
  return async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") {
      assert.equal(url.pathname, `/repos/${fork}/commits/master`);
      return Response.json(
        { sha: (await githubState(root)).commit?.sha ?? patch.base_sha },
        { headers: { date: new Date(instant).toUTCString() } },
      );
    }
    assert.equal(url.hostname, "sonarcloud.io");
    if (url.pathname.endsWith("/list"))
      return Response.json(await sonarqubePr());
    if (url.pathname.endsWith("/project_status"))
      return Response.json(await service("sonar-gate-ok"));
    if (url.pathname.endsWith("/project_analyses/search"))
      return Response.json({ analyses: [await mainAnalysis()] });
    if (url.searchParams.has("issues")) {
      const item = await service("sonar-issue-fixed");
      Object.assign(item.issues[0], { key: ir.issue.issue_key, project });
      return Response.json(item);
    }
    return Response.json(await service("sonar-pr-issues-none"));
  };
}
function fakeClock(signal) {
  let now = startedMs;
  return {
    now: () => now,
    async sleep(ms, peer) {
      const target = now + ms;
      if (peer === signal) {
        while (now < target) {
          now = Math.min(now + 60_000, target);
          await delay(12);
        }
      } else {
        while (!peer?.aborted && now < target) await delay(4);
      }
    },
  };
}
async function intake(store, _options, _id, announced) {
  if (!announced)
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
  return {
    queue: [
      {
        task_id: taskId,
        issue_key: ir.issue.issue_key,
        rule: ir.rule.key,
        file: ir.target.file,
        line: ir.issue.uses[0].line,
      },
    ],
  };
}

async function fakeTirion(root) {
  const file = join(root, "tirion");
  const body = `import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
const path = ${JSON.stringify(join(root, "tirion-starts.json"))};
let input = ''; for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
const sessions = JSON.parse(readFileSync(path, 'utf8'));
sessions.push({ session: args[args.indexOf('--session-id')+1], input });
writeFileSync(path, JSON.stringify(sessions), { flush: true });
if (sessions.length === 1) { process.kill(process.ppid, 'SIGKILL'); setInterval(() => {}, 500); }
else { process.stdout.write(await Promise.resolve('')); }
`;
  await writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });
  await writeFile(join(root, "tirion-starts.json"), "[]");
}
async function fixerOnly(files, plan, svc) {
  const config = await loadFixerConfig(
    new URL("../../config/fixer.json", import.meta.url),
  );
  const root = plan.config["runs-root"];
  const opts = {
    clone: plan.config.clone,
    runId,
    taskId,
    base: patch.base_sha,
    workRoot: plan.config["work-root"],
    git: async (args) => {
      if (args.includes("init")) await mkdir(args.at(-1), { recursive: true });
      if (args.includes("worktree"))
        await mkdir(args.at(-2), { recursive: true });
      return Buffer.from(patch.base_sha);
    },
  };
  await runTaskWorkflow(files, {
    fix: async () => {
      const receipt = await step(
        files,
        "P6",
        "06-plug.json",
        {},
        (value) => value,
        async () =>
          runJob(
            files,
            opts,
            await readJob(files),
            Buffer.from("fixture edit\n"),
            {
              config,
              program: join(root, "tirion"),
              env: {
                HOME: root,
                PATH: "/usr/bin:/bin",
                TIRION_HOME: plan.config["tirion-home"],
                NO_COLOR: "1",
              },
              configCommand: async (args) => {
                if (!args[2].startsWith("role_options"))
                  return readFile(
                    new URL(
                      `./tirion/config-show/${args[2]}.json`,
                      import.meta.url,
                    ),
                    "utf8",
                  );
                return "{}";
              },
              now: svc.clock.now,
              sleep: svc.clock.sleep,
              plannedEnd: startedMs + durationMs,
              night: true,
            },
          ),
      );
      assert.equal(receipt.status, "accepted");
    },
    witness: async () => {},
    judge: async () => {
      const ctx = {
        runId,
        taskId,
        project,
        fork,
        mode: "watch",
        tiers: [1, 2],
      };
      const verdict = await writeVerdict({
        files,
        ctx,
        pr: null,
        reasons: ["R16_EMPTY_PATCH"],
        confirmation: null,
        merge: { merged: false, reasons: [] },
        gateHash: digest("fixture"),
        local: null,
      });
      await publishVerdict(files, verdict);
    },
  });
}
async function child(root, point, launch) {
  assert.equal(process.env.HONEST_GREEN_KILL_AT, point);
  const signal = new AbortController().signal;
  const plan = {
    id: runId,
    mode: point === "KP5" ? "merge" : "watch",
    startedMs,
    durationMs,
    maxTasks: 1,
    onlyRule: null,
    fiveHour: 8000,
    weekly: 8000,
    config: {
      "runs-root": root,
      fork,
      "project-key": project,
      clone: join(root, "clone"),
      "tirion-home": join(root, "tirion-home"),
      "work-root": join(root, "work"),
      "sandbox-root": join(root, "sandbox"),
      gh: join(where(root), "gh"),
      git: join(where(root), "git"),
    },
  };
  await runNight(
    plan,
    {
      stdin: true,
      signal,
      ...(launch === "resume" ? { source: "supervise.sh" } : {}),
    },
    {
      clock: fakeClock(signal),
      fetch: services(root),
      disk,
      credentials,
      intake,
      ...(point === "KP1" ? { task: fixerOnly } : {}),
    },
  );
}
function launch(root, point, mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, point, root, mode], {
      stdio: ["ignore", "ignore", "inherit"],
      env: { PATH: "/usr/bin:/bin", HONEST_GREEN_KILL_AT: point },
    });
    const timer = globalThis.setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      globalThis.clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}
async function verify(root) {
  const state = await githubState(root);
  return verifyRun({
    runDir: where(root),
    runId,
    minHours: durationMs / 3_600_000,
    evidence: {
      mainCommits: async () => (state.commit ? [state.commit] : []),
      pullRequest: async ({ number }) => {
        const pr = state.pr;
        assert.equal(number, pr.number);
        return {
          headSha: pr.headRefOid,
          body: pr.body,
          createdAt: pr.createdAt,
          mergeSha: pr.mergeCommit?.oid ?? null,
          mergedAt: pr.mergedAt,
        };
      },
      analysis: async ({ scope }) => {
        if (scope === "pr")
          return cloudPrAnalysis((await sonarqubePr()).pullRequests[0]);
        const row = await mainAnalysis();
        return { id: row.key, revision: row.revision, time: row.date };
      },
    },
  });
}
async function verifyRecovery(root, point, killedEvents) {
  const { events } = await readEvents(join(where(root), "events.jsonl"));
  assert.equal(events.filter(({ event }) => event === "task.start").length, 1);
  assert.equal(
    events.filter(({ event }) => event === "task.verdict").length,
    1,
  );
  assert.equal(events.filter(({ event }) => event === "run.resumed").length, 1);
  const expected = { KP1: "P6", KP4: "P9", KP5: "P12" }[point];
  assert.equal(
    killedEvents.filter(({ event }) => event === "step.start").at(-1)?.step,
    expected,
  );
  assert.equal(
    events
      .slice(killedEvents.length)
      .find(({ event }) => event === "step.start")?.step,
    expected,
  );
  if (point === "KP1") {
    const launches = await load(join(root, "tirion-starts.json"));
    assert.equal(launches.length, 2);
    assert.equal(launches[0].session, launches[1].session);
    assert.equal(launches[1].input, "continue\n");
    assert.equal(
      await readProcessIdentity((await load(identityPath(root))).pid),
      null,
    );
  } else {
    const after = await githubState(root);
    assert.equal(after.creates, 1);
    assert.equal(after.pushes, 1);
    assert.equal(after.merges, point === "KP5" ? 1 : 0);
    assert.equal(
      events.filter(({ event }) => event === "fixer.exit").length,
      0,
    );
    assert.equal(
      digest(await readFile(join(taskFolder(root), "07-patch.diff"))),
      patch.diff_sha256,
    );
  }
  const checks = await verify(root);
  assert.deepEqual(
    checks.filter(({ status }) => status !== "PASS"),
    [],
  );
}
async function simulate(point) {
  const root = await mkdtemp(join(tmpdir(), "wp7-plug-"));
  try {
    await seed(root, point);
    if (point === "KP1") await fakeTirion(root);
    assert.deepEqual(await launch(root, point, "start"), {
      code: null,
      signal: "SIGKILL",
    });
    const { events } = await readEvents(join(where(root), "events.jsonl"));
    if (point === "KP1")
      assert(await readProcessIdentity((await load(identityPath(root))).pid));
    assert.deepEqual(await launch(root, point, "resume"), {
      code: 0,
      signal: null,
    });
    await verifyRecovery(root, point, events);
  } finally {
    if (point === "KP1") {
      const identity = await load(identityPath(root)).catch(() => null);
      if (identity) await stopOrphan(identity);
    }
    await rm(root, { recursive: true, force: true });
  }
}
const [point, root, mode] = process.argv.slice(2);
assert(["KP1", "KP4", "KP5"].includes(point));
try {
  if (root) await child(root, point, mode);
  else await simulate(point);
} catch (error) {
  console.error(`SIMULATED ${point}:`, error);
  process.exitCode = 1;
}

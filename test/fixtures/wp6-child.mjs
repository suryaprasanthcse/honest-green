import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
const { Response } = globalThis;

const src = new URL("../../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(src) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    )
      return next(specifier.replace(/\.js$/u, ".ts"), context);
    return next(specifier, context);
  },
});
const { openRunStore } = await import("../../src/store/run-store.ts");
const { judgeTask } = await import("../../src/tools/judge-one.ts");
const { createSonar } = await import("../../src/tools/sonar-check.ts");
const { eventHistory } = await import("../../src/tools/artifacts.ts");
const dir = process.argv[2];
const runId = "20261219T151153-a520";
const taskId = "a3a12c09fa38";
const fork = "suryaprasanthcse/arrow";
const project = "suryaprasanthcse_arrow";
const prefix = `tasks/${taskId}`;
const mode = "merge";
const time = "2026-12-19T10:00:00Z";
const clock = {
  now: () => Date.parse(time),
  sleep: async () => {
    throw new Error("Unexpected polling");
  },
};
const fixture = async (name) =>
  JSON.parse(
    await readFile(new URL(`./services/${name}.json`, import.meta.url), "utf8"),
  );
const patch = JSON.parse(
  await readFile(join(dir, prefix, "07-patch.json"), "utf8"),
).output;
const ir = JSON.parse(
  await readFile(join(dir, prefix, "04-ir.json"), "utf8"),
).output;
const empty = await fixture("sonar-pr-issues-none");
const sonar = createSonar(project, async (input) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/list")) {
    const raw = await fixture("sonar-pr-list-arrow");
    const [row] = raw.pullRequests;
    row.commit.sha = patch.head_sha;
    row.branch = `hg/${runId.slice(-4)}/${taskId}`;
    row.analysisDate = time.replace("Z", "+0000");
    return Response.json(raw);
  }
  if (url.pathname.endsWith("/project_status"))
    return Response.json(await fixture("sonar-gate-ok"));
  if (url.pathname.endsWith("/project_analyses/search")) {
    const [analysis] = (await fixture("sonar-analyses")).analyses;
    return Response.json({
      analyses: [{ ...analysis, date: time.replace("Z", "+0000") }],
    });
  }
  if (url.searchParams.has("issues")) {
    const data = await fixture("sonar-issue-fixed");
    Object.assign(data.issues[0], { key: ir.issue.issue_key, project });
    return Response.json(data);
  }
  return Response.json(empty);
});
const store = await openRunStore({
  runDir: dir,
  runId,
  now: () => new Date(time),
  launch: {
    fork,
    branch: "master",
    main_start_sha: patch.base_sha,
    mode,
    stdin_closed: true,
  },
});
try {
  if (!(await eventHistory({ dir })).some((e) => e.event === "queue.ready"))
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
  const verdict = await judgeTask(
    { dir, prefix, runId, taskId, store },
    { runId, taskId, fork, project, mode, tiers: [1, 2] },
    {
      sonar,
      clock,
      repository: join(dir, "objects.git"),
      gh: join(dir, "gh"),
      git: join(dir, "git"),
      token: () => "fixture-credential-42",
    },
  );
  if (verdict.verdict !== "MERGED")
    throw new Error(`Unexpected verdict ${verdict.verdict}`);
} finally {
  await store.close();
}
process.disconnect();

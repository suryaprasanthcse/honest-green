import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { intake } from "../src/picker/intake.js";
import { policySha256 } from "../src/config/policy.js";
import { loadPauseState } from "../src/picker/pauses.js";

const projectKey = "suryaprasanthcse_arrow";
const sha = "2224255c4acc594d734cef0bbc83360452a67983";
const fixture = join(process.cwd(), "test/fixtures/sonar");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "picker-recovery-"));
  dirs.push(root);
  const from = join(root, "input");
  mkdirSync(from);
  for (const [name, source] of [
    ["page-001.json", "issues-p1.json"],
    ["profile.json", "profiles.json"],
    ["analysis.json", "analyses.json"],
    ["branches.json", "branches.json"],
  ])
    copyFileSync(join(fixture, source!), join(from, name!));
  return {
    root,
    from,
    options: {
      stdinClosed: true,
      fork: "owner/repo",
      projectKey,
      runId: "20261220T001000-a111",
      runDir: join(root, "run"),
    },
  };
}
const setJson = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value));

it("honors earlier completed verdicts, recovering refusal identity from the IR", async () => {
  const { root, from, options } = setup();
  const first = await intake({ ...options, from });
  const [merged, refused, stale, incomplete, oldDigest] = first.queue;
  const tasks = join(root, "run/tasks");
  function prior(name: string, verdict?: unknown, ir?: unknown) {
    const task = join(tasks, name);
    mkdirSync(task, { recursive: true });
    if (verdict !== undefined) setJson(join(task, "14-verdict.json"), verdict);
    if (ir !== undefined) setJson(join(task, "04-ir.json"), ir);
  }
  prior("merged", { issue_key: merged!.issue_key, verdict: "MERGED" });
  prior(
    "refused",
    { output: { verdict: "REFUSED" } },
    {
      output: {
        issue: { issue_key: refused!.issue_key },
        versions: { policy_sha256: policySha256, prompt: "fix-v1" },
      },
    },
  );
  prior("stale", {
    issue_key: stale!.issue_key,
    policy_version: "old",
    prompt_version: "fix-v1",
    output: { verdict: "REFUSED" },
  });
  prior("missing-key", { output: { verdict: "REFUSED" } });
  prior("missing-verdict", { issue_key: incomplete!.issue_key });
  prior("missing-file");
  prior("old-digest", {
    issue_key: oldDigest!.issue_key,
    verdict: "REFUSED",
    prompt_version: "fix-v1",
    policy_version:
      "393f467b397f5fa441ba33b22fabaf08ba4e952ba7737bc658385e64876d3f5e",
  });
  const result = await intake({
    ...options,
    from,
    runId: "20261220T001001-a222",
    runDir: join(root, "next"),
  });
  expect(result.queue.map(({ issue_key }) => issue_key)).not.toContain(
    merged!.issue_key,
  );
  expect(result.queue.map(({ issue_key }) => issue_key)).not.toContain(
    refused!.issue_key,
  );
  expect(result.queue.map(({ issue_key }) => issue_key)).toContain(
    stale!.issue_key,
  );
  expect(result.queue.map(({ issue_key }) => issue_key)).toContain(
    incomplete!.issue_key,
  );
  expect(result.queue.map(({ issue_key }) => issue_key)).toContain(
    oldDigest!.issue_key,
  );
});

it("recovers a missing queue projection from the completed envelope and never reannounces it", async () => {
  const { options, from } = setup();
  const first = await intake({ ...options, from });
  const path = join(options.runDir, "03-queue.json");
  const bytes = readFileSync(path);
  unlinkSync(path);
  let fetches = 0;
  const result = await intake({
    ...options,
    fetch: async () => {
      fetches++;
      throw new Error("unexpected GET");
    },
    sleep: async () => undefined,
  });
  expect(result.queue).toEqual(first.queue);
  expect(fetches).toBe(0);
  expect(readFileSync(path)).toEqual(bytes);
  const events = readFileSync(join(options.runDir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.filter((event) => event.event === "queue.ready")).toHaveLength(
    1,
  );
  expect(
    events.some(
      (event) => event.event === "step.reused" && event.step === "P3",
    ),
  ).toBe(true);
});

it("fails closed on corrupted or replaced P3 artifacts", async () => {
  const { options, from } = setup();
  await intake({ ...options, from });
  const envelope = join(options.runDir, "01-intake/p3.step.json");
  const original = JSON.parse(readFileSync(envelope, "utf8"));
  setJson(envelope, { ...original, status: "pending" });
  await expect(intake(options)).rejects.toThrow("Invalid saved P3 envelope");
  setJson(envelope, { ...original, idem_key: "f".repeat(64) });
  await expect(intake(options)).rejects.toThrow("invalid identity");
  setJson(envelope, { ...original, output: { queue: [{}], rejected: [] } });
  await expect(intake(options)).rejects.toThrow("Invalid saved P3 output");
  setJson(envelope, original);
  const queue = join(options.runDir, "03-queue.json");
  writeFileSync(queue, "[]\n");
  await expect(intake(options)).rejects.toThrow("refusing to overwrite");
  expect(readFileSync(queue, "utf8")).toBe("[]\n");
});

it("rejects pause state with an invalid counter instead of resetting durable state", async () => {
  const { root } = setup();
  setJson(join(root, "pauses.json"), {
    rule_counters: null,
    file_counters: {},
    paused_rules: [],
    paused_files: [],
  });
  await expect(loadPauseState(root)).rejects.toThrow(
    "Invalid pauses.json state",
  );
});

it("rejects saved source when GitHub main differs from matching analysis and branch before writing", async () => {
  const { options, from } = setup();
  setJson(join(from, "github-main.json"), { sha: "f".repeat(40) });
  await expect(intake({ ...options, from })).rejects.toThrow("does not match");
  expect(() => readFileSync(join(options.runDir, "events.jsonl"))).toThrow();
});

it("rejects invalid source evidence before writing a launch event", async () => {
  const cases = [
    [
      "analysis.json",
      { analyses: [{ revision: "f".repeat(40) }] },
      "does not match",
    ],
    ["github-main.json", { sha: "bad" }, "no commit SHA"],
    [
      "profile.json",
      {
        component: {
          measures: [{ metric: "quality_profiles", value: "invalid JSON" }],
        },
      },
      "quality profile",
    ],
    ["page-001.json", { paging: { total: -1 }, issues: [] }, "valid total"],
    ["page-001.json", { total: 1 }, "no issue array"],
    ["page-001.json", { total: 42, issues: [] }, "does not match total"],
    ["page-002.json", { total: 1, issues: [] }, "total is inconsistent"],
  ] as const;
  for (const [file, payload, error] of cases) {
    const { options, from } = setup();
    setJson(join(from, file), payload);
    await expect(intake({ ...options, from })).rejects.toThrow(error);
    expect(() => readFileSync(join(options.runDir, "events.jsonl"))).toThrow();
  }
});

it("discards a drifting sweep and polls until the GitHub SHA is analyzed", async () => {
  const { options } = setup();
  let pageTwo = 0;
  let analyses = 0;
  const waits = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === "api.github.com") return Response.json({ sha });
    if (url.pathname.includes("measures"))
      return new Response(readFileSync(join(fixture, "profiles.json")));
    if (url.pathname.includes("branches"))
      return new Response(readFileSync(join(fixture, "branches.json")));
    if (url.pathname.includes("analyses"))
      return Response.json({
        analyses: [{ revision: ++analyses === 1 ? "f".repeat(40) : sha }],
      });
    if (url.searchParams.get("p") === "1")
      return Response.json({
        total: 501,
        issues: Array.from({ length: 500 }, (_, i) => ({
          key: `synthetic-${i}`,
        })),
      });
    return Response.json({
      total: ++pageTwo === 1 ? 502 : 501,
      issues: [{ key: "last" }],
    });
  };
  const result = await intake({ ...options, fetch: fetcher, sleep: waits });
  expect(result.total).toBe(501);
  expect(result.rejected).toHaveLength(501);
  expect(pageTwo).toBe(2);
  expect(waits.mock.calls).toEqual([[20000]]);
});

it("preserves an eligible report-only issue with no line", async () => {
  const { options, from } = setup();
  setJson(join(from, "page-001.json"), {
    total: 1,
    issues: [
      {
        key: "no-line",
        rule: "python:S117",
        component: `${projectKey}:arrow/name.py`,
        effort: "1min",
        status: "OPEN",
      },
    ],
  });
  const result = await intake({ ...options, from });
  expect(result.queue).toEqual([
    expect.objectContaining({ issue_key: "no-line", line: null }),
  ]);
});

it("times out after the analysis polling budget without sleeping in a test", async () => {
  const { options } = setup();
  const waits = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === "api.github.com") return Response.json({ sha });
    if (url.pathname.includes("measures"))
      return new Response(readFileSync(join(fixture, "profiles.json")));
    if (url.pathname.includes("branches"))
      return new Response(readFileSync(join(fixture, "branches.json")));
    if (url.pathname.includes("analyses"))
      return Response.json({ analyses: [] });
    return Response.json({ total: 0, issues: [] });
  };
  await expect(
    intake({ ...options, fetch: fetcher, sleep: waits }),
  ).rejects.toThrow("within 15 minutes");
  expect(
    waits.mock.calls.map(([ms]) => ms).reduce((total, ms) => total + ms, 0),
  ).toBeLessThanOrEqual(900000);
});

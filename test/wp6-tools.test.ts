import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withGithub, type Execute } from "../src/tools/github.js";
import {
  checkPullRequest,
  createSonar,
  issueState,
  issueTotal,
  mainSnapshot,
} from "../src/tools/sonar-check.js";
import { confirmMerge } from "../src/tools/confirm.js";
import { hasCoAuthoredBy } from "../src/tools/merge.js";

const fork = "suryaprasanthcse/arrow";
const project = "suryaprasanthcse_arrow";
const fixture = (file: string) =>
  readFile(new URL(`./fixtures/services/${file}`, import.meta.url), "utf8");
const at = Date.parse("2026-12-18T16:50:30Z");

function clock(start = at) {
  let now = start;
  return {
    now: () => now,
    sleep: vi.fn(async (ms: number) => {
      now += ms;
    }),
  };
}

describe("WP6 service boundaries", () => {
  it("detects co-authored trailers linearly, including hostile messages", () => {
    expect(hasCoAuthoredBy("  co-authored-by : x")).toBe(true);
    expect(hasCoAuthoredBy("x".repeat(200_000))).toBe(false);
  });
  it("resolves gh from temporary PATH cases (found, skipped, realpathed, absent)", async () => {
    const paths = process.env.PATH;
    const root = await mkdtemp(join(tmpdir(), "hg-gh-path-"));
    const bin = join(root, "bin");
    await mkdir(bin);
    const executable = join(bin, "gh");
    await writeFile(
      executable,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ ref: "refs/heads/master", object: { type: "commit", sha: "2224255c4acc594d734cef0bbc83360452a67983", url: "https://api.github.com/repos/${fork}/git/commits/2224255c4acc594d734cef0bbc83360452a67983" }, url: "https://api.github.com/repos/${fork}/git/refs/heads/master" }))});\n`,
      { mode: 0o700 },
    );
    process.env.PATH = bin;
    try {
      let invoked = "";
      await withGithub(
        {
          fork,
          runFork: fork,
          mode: "watch",
          execute: async (program) => {
            invoked = program;
            return {
              code: 0,
              stdout: await fixture("gh-ref-master.json"),
              stderr: "",
            };
          },
        },
        async (gh) => {
          await expect(gh.main()).resolves.toBe(
            "2224255c4acc594d734cef0bbc83360452a67983",
          );
        },
      );
      expect(invoked).toBe(executable);
      const notExecutable = join(root, "not-executable");
      const linked = join(root, "linked");
      const empty = join(root, "empty");
      await Promise.all(
        [notExecutable, linked, empty].map((dir) => mkdir(dir)),
      );
      await writeFile(join(notExecutable, "gh"), "not executable", {
        mode: 0o600,
      });
      await symlink(executable, join(linked, "gh"));
      const invokeWithPath = async (path: string, expected?: string) => {
        process.env.PATH = path;
        let program = "";
        const result = withGithub(
          {
            fork,
            runFork: fork,
            mode: "watch",
            execute: async (name) => {
              program = name;
              return {
                code: 0,
                stdout: await fixture("gh-ref-master.json"),
                stderr: "",
              };
            },
          },
          async (gh) => gh.main(),
        );
        if (!expected)
          return expect(result).rejects.toThrow("GitHub CLI (gh) not found");
        await expect(result).resolves.toBe(
          "2224255c4acc594d734cef0bbc83360452a67983",
        );
        expect(program).toBe(expected);
      };
      await invokeWithPath(`${notExecutable}:${bin}`, executable);
      const relativePath = relative(process.cwd(), bin);
      expect(isAbsolute(relativePath)).toBe(false);
      await invokeWithPath(relativePath);
      await invokeWithPath(linked, executable);
      await invokeWithPath(empty);
    } finally {
      process.env.PATH = paths;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins every target, isolates gh configuration and does not put credentials in arguments", async () => {
    const calls: string[][] = [];
    const entries: unknown[] = [];
    const execute: Execute = async (_program, args, env) => {
      calls.push(args);
      entries.push([
        env.GH_TOKEN,
        await readdir(env.GH_CONFIG_DIR!),
        Object.keys(env),
      ]);
      return {
        code: 0,
        stdout: await fixture("gh-ref-master.json"),
        stderr: "",
      };
    };
    const root = await mkdtemp(join(tmpdir(), "hg-gh-test-"));
    try {
      await withGithub(
        {
          fork,
          runFork: fork,
          mode: "watch",
          execute,
          gh: "/stand-in/gh",
          envFile: join(root, ".env"),
          token: () => "test-token",
        },
        async (gh) => {
          expect(await gh.main()).toBe(
            "2224255c4acc594d734cef0bbc83360452a67983",
          );
          expect("merge" in gh).toBe(false);
        },
      );
      expect(calls[0]).toContain(`repos/${fork}/git/ref/heads/master`);
      expect(calls[0]!.join(" ")).not.toContain("test-token");
      expect(entries[0]).toEqual([
        "test-token",
        [],
        expect.not.arrayContaining(["GITHUB_TOKEN", "GITHUB_TOKEN_FORK"]),
      ]);
      await expect(
        withGithub(
          {
            fork: "other/arrow",
            runFork: fork,
            mode: "merge",
            execute,
            gh: "/stand-in/gh",
          },
          async () => {},
        ),
      ).rejects.toThrow();
      await expect(
        withGithub(
          {
            fork: "arrow-py/arrow",
            runFork: "arrow-py/arrow",
            mode: "merge",
            execute,
            gh: "/stand-in/gh",
          },
          async () => {},
        ),
      ).rejects.toThrow();

      // Inspect both recorded GraphQL views and the explicitly scoped REST projections.
      const closed = JSON.parse(await fixture("gh-pr-closed.json"));
      const merged = JSON.parse(await fixture("gh-pr-merged.json"));
      const main = JSON.parse(await fixture("gh-ref-master.json"));
      const commit = JSON.parse(await fixture("gh-merge-commit.json"));
      const branch = "hg/a520/a3a12c09fa38";
      const projected = {
        ...merged,
        url: `https://github.com/${fork}/pull/${merged.number}`,
        baseRefName: "master",
        headRefName: branch,
      };
      const good = { code: 0, stdout: "", stderr: "" };
      let reply = good;
      const replyWith = (value: unknown) => {
        reply = { ...good, stdout: JSON.stringify(value) };
      };
      const options = {
        fork,
        runFork: fork,
        mode: "merge" as const,
        gh: "/stand-in/gh",
        execute: async () => reply,
        token: () => "some-test-token",
      };
      await withGithub(options, async (gh) => {
        replyWith(closed);
        expect(await gh.view(closed.number)).toMatchObject({
          state: "CLOSED",
          mergeSha: null,
        });
        await expect(gh.view(closed.number + 1)).rejects.toThrow(
          "Wrong GitHub PR number",
        );
        for (const changed of [
          { ...closed, state: "closed" },
          { ...closed, isCrossRepository: true },
          {
            ...closed,
            headRepositoryOwner: {
              ...closed.headRepositoryOwner,
              login: "other",
            },
          },
          { ...closed, baseRefName: "main" },
          { ...closed, mergeCommit: projected.mergeCommit },
          { ...closed, mergedAt: projected.mergedAt },
          { ...closed, url: merged.url },
        ]) {
          replyWith(changed);
          await expect(gh.view(closed.number)).rejects.toThrow();
        }
        replyWith(projected);
        expect(await gh.view(projected.number)).toMatchObject({
          state: "MERGED",
          mergeSha: projected.mergeCommit.oid,
        });
        replyWith([projected, { ...projected, number: closed.number }]);
        await expect(gh.find(branch)).rejects.toThrow("Duplicate");
        replyWith([closed]);
        await expect(gh.find(branch)).rejects.toThrow("branch");
        await expect(gh.find("unstable/branch")).rejects.toThrow("branch");
        replyWith(commit);
        expect(await gh.commit(commit.sha)).toMatchObject({
          message: commit.message,
          parents: commit.parents,
        });
        await expect(gh.commit(commit.parents[0])).rejects.toThrow(
          "Wrong GitHub commit",
        );
        for (const changed of [
          { ...main, ref: "refs/heads/other" },
          { ...main, object: { ...main.object, type: "tree" } },
          { ...main, url: merged.url },
        ]) {
          replyWith(changed);
          await expect(gh.main()).rejects.toThrow("Wrong GitHub main ref");
        }
        replyWith({ number: closed.number, comments: [] });
        await expect(gh.comments(999)).rejects.toThrow(
          "Wrong GitHub comments PR",
        );
        await expect(
          gh.merge!(closed.number, closed.headRefOid, "Squash", "short-key"),
        ).rejects.toThrow("Invalid squash input");
        await expect(
          gh.push(branch, closed.headRefOid, "relative.git"),
        ).rejects.toThrow("Invalid captured Git");
        await expect(
          gh.push(branch, closed.headRefOid, join(root, "colon:repo")),
        ).rejects.toThrow("Invalid captured Git");
        await expect(
          gh.create(branch, "some-test-token", "body"),
        ).rejects.toThrow("Unsafe GitHub argument");
        replyWith({ body: "some-test-token" });
        await expect(gh.main()).rejects.toThrow("GitHub command failed");
      });
      await expect(
        withGithub({ ...options, gh: "relative" }, async () => {}),
      ).rejects.toThrow("absolute");
      await expect(
        withGithub({ ...options, gh: "/bin/gh;other" }, async () => {}),
      ).rejects.toThrow("absolute");
      await expect(
        withGithub({ ...options, git: "relative" }, async () => {}),
      ).rejects.toThrow("absolute");

      const executable = join(root, "gh");
      await writeFile(
        executable,
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(main))});\n`,
        { mode: 0o700 },
      );
      await withGithub(
        { ...options, execute: undefined, gh: executable },
        async (gh) => {
          expect(await gh.main()).toBe(main.object.sha);
        },
      );
      await withGithub(
        { ...options, execute: undefined, gh: join(root, "missing") },
        async (gh) => {
          await expect(gh.main()).rejects.toThrow("GitHub command failed");
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const badGithubAnswers: Array<
    [string, string, (value: Record<string, unknown>) => unknown, string]
  > = [
    [
      "wrong owner",
      "pr",
      (value) => ({
        ...value,
        headRepositoryOwner: {
          ...(value.headRepositoryOwner as Record<string, unknown>),
          login: "wrong-owner",
        },
      }),
      "does not belong",
    ],
    [
      "wrong base",
      "pr",
      (value) => ({ ...value, baseRefName: "trunk" }),
      "does not belong",
    ],
    [
      "malformed ref",
      "ref",
      (value) => ({
        ...value,
        object: { ...(value.object as Record<string, unknown>), type: "tree" },
      }),
      "Wrong GitHub main ref",
    ],
  ];
  it.each(badGithubAnswers)(
    "rejects a fixture-backed GitHub response with %s",
    async (_name, kind, change, expected) => {
      const source = JSON.parse(
        await fixture(
          kind === "ref" ? "gh-ref-master.json" : "gh-pr-closed.json",
        ),
      );
      const answer = change(source);
      const execute: Execute = async () => ({
        code: 0,
        stdout: JSON.stringify(answer),
        stderr: "",
      });
      await withGithub(
        { fork, runFork: fork, mode: "watch", gh: "/stand-in/gh", execute },
        async (gh) => {
          if (kind === "ref") await expect(gh.main()).rejects.toThrow(expected);
          else await expect(gh.view(source.number)).rejects.toThrow(expected);
        },
      );
    },
  );

  it("uses the real missing-PR diagnostic and refuses writes without credentials", async () => {
    const execute = vi.fn<Execute>(async () => ({
      code: 1,
      stdout: "",
      stderr: await fixture("gh-pr-view-missing.err"),
    }));
    await withGithub(
      {
        fork,
        runFork: fork,
        mode: "merge",
        execute,
        gh: "/stand-in/gh",
        token: () => undefined,
      },
      async (gh) => {
        expect(await gh.view(999)).toBeNull();
        await expect(
          gh.create("hg/a520/a3a12c09fa38", "Title", "Body"),
        ).rejects.toThrow("token");
      },
    );
    expect(execute).toHaveBeenCalledTimes(1);
    await withGithub(
      {
        fork,
        runFork: fork,
        mode: "merge",
        execute,
        gh: "/stand-in/gh",
        token: () => " ",
      },
      async (gh) => {
        await expect(gh.close(1)).rejects.toThrow("token");
      },
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("retries transient night-only Sonar failures but rejects bad authentication and corrupt snapshots", async () => {
    const outages = [
      new Response("", { status: 429 }),
      new Response("", { status: 503 }),
      new TypeError("fixture link down"),
      new DOMException("fixture timeout", "TimeoutError"),
    ];
    const responses = new Map([
      ["/api/project_pull_requests/list", "sonar-pr-list-arrow.json"],
      ["/api/qualitygates/project_status", "sonar-gate-ok.json"],
      ["/api/issues/search", "sonar-pr-issues-none.json"],
    ]);
    const sonar = createSonar(project, async (input) => {
      const outage = outages.shift();
      if (outage instanceof Error) throw outage;
      if (outage) return outage;
      return new Response(
        await fixture(responses.get(new URL(String(input)).pathname)!),
      );
    });
    const timer = clock();
    const head = "87245ce9154b4c1402b8ef6279b2e6624f64e498";
    await expect(
      checkPullRequest(sonar, 1, head, at, timer, true),
    ).resolves.toMatchObject({ gate_status: "OK", analysed_sha: head });
    expect(timer.sleep).toHaveBeenCalledTimes(4);
    const noAuth = createSonar(
      project,
      async () => new Response("", { status: 401 }),
    );
    await expect(
      checkPullRequest(noAuth, 1, head, at, timer, true),
    ).rejects.toThrow("request failed");
    const wrongJson = createSonar(
      project,
      async () => new Response("not json"),
    );
    await expect(
      checkPullRequest(wrongJson, 1, head, at, timer, true),
    ).rejects.toThrow();
    expect(timer.sleep).toHaveBeenCalledTimes(4);
  });

  it("treats the captured pending PR as running, while rejecting malformed fields", async () => {
    const pending = JSON.parse(await fixture("sonar-pr-list-pending.json"));
    const finished = JSON.parse(await fixture("sonar-pr-list-arrow.json"));
    finished.pullRequests[0].key = "3";
    const gate = JSON.parse(await fixture("sonar-gate-ok.json"));
    const issues = JSON.parse(await fixture("sonar-pr-issues-none.json"));
    const pendingPath = "/api/project_pull_requests/list";
    const fetchFor = (lists: unknown[]) => {
      let reads = 0;
      const fetcher: typeof fetch = async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === pendingPath)
          return Response.json(lists[Math.min(reads++, lists.length - 1)]);
        if (path.endsWith("project_status")) return Response.json(gate);
        return Response.json(issues);
      };
      return { sonar: createSonar(project, fetcher), reads: () => reads };
    };
    const head = finished.pullRequests[0].commit.sha;
    const completing = fetchFor([pending, finished, finished]);
    const timer = clock();
    await expect(
      checkPullRequest(completing.sonar, 3, head, at, timer),
    ).resolves.toMatchObject({ gate_status: "OK" });
    expect(timer.sleep).toHaveBeenCalledTimes(1);
    expect(completing.reads()).toBe(3);

    const timingOut = fetchFor([pending]);
    const deadline = clock(at + 899_999);
    await expect(
      checkPullRequest(timingOut.sonar, 3, head, at, deadline),
    ).rejects.toThrow("E06_SONAR_TIMEOUT");
    expect(deadline.sleep).toHaveBeenCalledExactlyOnceWith(1);

    const commitOnly = structuredClone(pending);
    commitOnly.pullRequests[0].commit = { sha: head };
    commitOnly.pullRequests[0].analysisDate =
      finished.pullRequests[0].analysisDate;
    const waitsForStatus = fetchFor([commitOnly]);
    const statusTimer = clock(at + 899_999);
    await expect(
      checkPullRequest(waitsForStatus.sonar, 3, head, at, statusTimer),
    ).rejects.toThrow("E06_SONAR_TIMEOUT");
    expect(statusTimer.sleep).toHaveBeenCalledExactlyOnceWith(1);

    const invalidCases = [
      (row: Record<string, unknown>) => {
        row.commit = "bad";
      },
      (row: Record<string, unknown>) => {
        row.analysisDate = 42;
      },
      (row: Record<string, unknown>) => {
        row.status = { qualityGateStatus: 42 };
      },
    ];
    for (const invalidate of invalidCases) {
      const broken = structuredClone(pending);
      invalidate(broken.pullRequests[0]);
      const service = fetchFor([broken]);
      await expect(
        checkPullRequest(service.sonar, 3, head, at, clock()),
      ).rejects.toThrow();
    }

    const secondRead = fetchFor([finished, pending, finished, finished]);
    const secondTimer = clock();
    await expect(
      checkPullRequest(secondRead.sonar, 3, head, at, secondTimer),
    ).resolves.toMatchObject({ gate_status: "OK" });
    expect(secondRead.reads()).toBe(4);
    expect(secondTimer.sleep).toHaveBeenCalledTimes(1);
  });

  it("reads the real PR revision, timestamps, gate conditions, and new issue count", async () => {
    const named = new Map([
      ["/api/project_pull_requests/list", "sonar-pr-list-arrow.json"],
      ["/api/qualitygates/project_status", "sonar-gate-ok.json"],
      ["/api/issues/search", "sonar-pr-issues-none.json"],
    ]);
    const fetcher: typeof fetch = async (input) =>
      new Response(await fixture(named.get(new URL(String(input)).pathname)!));
    const timer = clock();
    const sonar = createSonar(project, fetcher);
    const result = await checkPullRequest(
      sonar,
      1,
      "87245ce9154b4c1402b8ef6279b2e6624f64e498",
      at,
      timer,
    );
    expect(result).toMatchObject({
      gate_status: "OK",
      new_issues: 0,
      project,
      analysed_at: "2026-12-18T16:50:30+0000",
      pr_url: `https://github.com/${fork}/pull/1`,
      branch: "spike/s8",
      target_branch: "master",
      reasons: [],
    });
    expect(timer.sleep).not.toHaveBeenCalled();

    const unavailable = (status: number) =>
      createSonar(project, (url, init) =>
        new URL(String(url)).pathname.includes("qualitygates")
          ? Promise.resolve(new Response("", { status }))
          : fetcher(url, init),
      );
    const missing = await checkPullRequest(
      unavailable(410),
      1,
      result.analysed_sha,
      at,
      timer,
    );
    expect(missing).toMatchObject({
      gate_status: "OK",
      conditions: [],
      reasons: ["R01_GATE_NOT_PASSED"],
    });
    await expect(
      checkPullRequest(unavailable(500), 1, result.analysed_sha, at, timer),
    ).rejects.toThrow("request failed");
    const stale = clock(at + 899_999);
    await expect(
      checkPullRequest(
        sonar,
        1,
        "2224255c4acc594d734cef0bbc83360452a67983",
        at,
        stale,
      ),
    ).rejects.toThrow("E06_SONAR_TIMEOUT");
    expect(stale.sleep).toHaveBeenCalledExactlyOnceWith(1);

    const raw = JSON.parse(await fixture("sonar-pr-list-arrow.json"));
    const rawGate = JSON.parse(await fixture("sonar-gate-ok.json"));
    const open = JSON.parse(await fixture("sonar-issue-open.json"));
    const check = (prs: unknown, issues: unknown = open) => {
      const simulated = createSonar(project, async (url) => {
        const p = new URL(String(url)).pathname;
        if (p.endsWith("/list")) return Response.json(prs);
        if (p.endsWith("/project_status")) return Response.json(rawGate);
        return Response.json(issues);
      });
      return checkPullRequest(simulated, 1, result.analysed_sha, at, timer);
    };
    await expect(check(raw)).resolves.toMatchObject({
      new_issues: 1,
      reasons: ["R02_NEW_ISSUES"],
    });
    await expect(
      check(raw, { ...open, paging: { ...open.paging, total: 0 } }),
    ).rejects.toThrow("Inconsistent Sonar issue count");
    await expect(check(raw, { ...open, issues: [] })).rejects.toThrow(
      "Inconsistent Sonar issue count",
    );
    const [row] = raw.pullRequests;
    await expect(
      check({ pullRequests: [row, { ...row, title: "Duplicate" }] }),
    ).rejects.toThrow("Duplicate Sonar PR keys");
    await expect(
      check({ pullRequests: [{ ...row, target: "main" }] }),
    ).rejects.toThrow("Inconsistent Sonar PR target");
    await expect(
      check({ pullRequests: [{ ...row, pullRequestId: null }] }),
    ).rejects.toThrow("Invalid Sonar PR analysis identity");
    await expect(
      check({ pullRequests: [{ ...row, analysisDate: "unknown" }] }),
    ).rejects.toThrow("Invalid Sonar PR analysis identity");
    const empty = JSON.parse(await fixture("sonar-pr-issues-none.json"));
    expect(() => issueTotal({ ...empty, ps: 0 })).toThrow();
    const again = clock();
    let polls = 0;
    const unstable = createSonar(project, async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p.endsWith("/list") && ++polls === 2)
        return Response.json({ pullRequests: [] });
      return fetcher(url, init);
    });
    await expect(
      checkPullRequest(unstable, 1, result.analysed_sha, at, again),
    ).resolves.toMatchObject({ gate_status: "OK" });
    expect(again.sleep).toHaveBeenCalledExactlyOnceWith(20_000);
  });

  it.each([
    ["open", "OPEN"],
    ["fixed", "FIXED"],
    ["unknown", null],
  ])("decodes the real %s issue response", async (name, state) => {
    const value = JSON.parse(await fixture(`sonar-issue-${name}.json`));
    expect(
      issueState(
        value,
        value.issues[0]?.key ?? "missing",
        value.issues[0]?.project ?? project,
      ),
    ).toBe(state);
  });

  it("fails closed on a fixture issue with an unknown status", async () => {
    const value = JSON.parse(await fixture("sonar-issue-open.json"));
    value.issues[0].issueStatus = "REOPENED";
    expect(
      issueState(value, value.issues[0].key, value.issues[0].project),
    ).toBeNull();
  });

  it("requests all main issue pages without a new-code-period filter", async () => {
    const requests: URL[] = [];
    const sonar = createSonar(project, async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const page = Number(url.searchParams.get("p"));
      const total = 501;
      return Response.json({
        total,
        p: page,
        ps: 500,
        paging: { pageIndex: page, pageSize: 500, total },
        issues: Array.from({ length: page === 1 ? 500 : 1 }, (_, i) => ({
          key: `${page}-${i}`,
        })),
      });
    });
    const all = await sonar.mainIssues();
    expect(all.issues).toHaveLength(501);
    expect(requests.map((url) => url.searchParams.get("p"))).toEqual([
      "1",
      "2",
    ]);
    expect(requests.every((url) => url.searchParams.get("ps") === "500")).toBe(
      true,
    );
    expect(
      requests.every((url) => !url.searchParams.has("inNewCodePeriod")),
    ).toBe(true);
  });

  it("rejects inconsistent main issue paging metadata from a service fixture", async () => {
    const fixturePage = JSON.parse(await fixture("sonar-pr-issues-none.json"));
    fixturePage.paging.total = fixturePage.total + 1;
    const sonar = createSonar(project, async () => Response.json(fixturePage));
    await expect(sonar.mainIssues()).rejects.toThrow(
      "Inconsistent Sonar issue page",
    );
  });

  it("rejects a main issue page with the wrong page index", async () => {
    const fixturePage = JSON.parse(await fixture("sonar-pr-issues-none.json"));
    fixturePage.paging.pageIndex = 2;
    const sonar = createSonar(project, async () => Response.json(fixturePage));
    await expect(sonar.mainIssues()).rejects.toThrow(
      "Inconsistent Sonar issue page",
    );
  });

  it("rejects a short main issue page", async () => {
    const sonar = createSonar(project, async () =>
      Response.json({
        total: 1,
        p: 1,
        ps: 500,
        paging: { pageIndex: 1, pageSize: 500, total: 1 },
        issues: [],
      }),
    );
    await expect(sonar.mainIssues()).rejects.toThrow(
      "Inconsistent Sonar issue page",
    );
  });

  it("rejects main issue pages when the service total changes", async () => {
    let page = 0;
    const sonar = createSonar(project, async () => {
      page += 1;
      const total = page === 1 ? 501 : 500;
      return Response.json({
        total,
        ps: 500,
        paging: { pageIndex: page, pageSize: 500, total },
        issues: Array.from({ length: page === 1 ? 500 : 0 }, (_, i) => ({
          key: `${page}-${i}`,
        })),
      });
    });
    await expect(sonar.mainIssues()).rejects.toThrow(
      "Changed Sonar issue total",
    );
  });

  it("confirms only a fixed issue absent from a fully captured known main set", async () => {
    const intake = JSON.parse(
      await readFile(
        new URL("./fixtures/sonar/issues-p1.json", import.meta.url),
        "utf8",
      ),
    );
    const known = new Set(intake.issues.map((row: { key: string }) => row.key));
    const fixed = JSON.parse(await fixture("sonar-issue-fixed.json"));
    const issueKey = fixed.issues[0].key;
    const { analyses } = JSON.parse(await fixture("sonar-analyses.json"));
    analyses[0].date = "2026-12-18T16:50:30+0000";
    const confirm = async (keys: string[], knownKeys?: ReadonlySet<string>) => {
      const sonar = createSonar(fixed.issues[0].project, async (input) => {
        const url = new URL(String(input));
        if (url.pathname.includes("project_analyses"))
          return Response.json({ analyses });
        if (url.searchParams.has("issues")) return Response.json(fixed);
        return Response.json({
          total: keys.length,
          p: 1,
          ps: 500,
          paging: { pageIndex: 1, pageSize: 500, total: keys.length },
          issues: keys,
        });
      });
      return confirmMerge(
        {
          merge_sha: analyses[0].revision,
          merged_at: new Date(at).toISOString(),
          pr_number: 1,
        },
        issueKey,
        sonar,
        clock(at + 20 * 60_000),
        async () => {},
        false,
        undefined,
        knownKeys,
      );
    };
    const keys = intake.issues.map((row: { key: string }) => ({
      key: row.key,
    }));
    await expect(
      confirm(
        keys.filter((row: { key: string }) => row.key !== issueKey),
        known,
      ),
    ).resolves.toMatchObject({ confirm: "confirmed", reason: "FIXED" });
    await expect(
      confirm(
        [
          ...keys.filter((row: { key: string }) => row.key !== issueKey),
          { key: "unknown" },
        ],
        known,
      ),
    ).resolves.toMatchObject({
      confirm: "unconfirmed",
      reason: "new_main_issues",
    });
    await expect(
      confirm([...keys, { key: issueKey }], new Set([...known, issueKey])),
    ).resolves.toMatchObject({
      confirm: "unconfirmed",
      reason: "issue_still_open",
    });
    await expect(confirm([], undefined)).resolves.toMatchObject({
      confirm: "unconfirmed",
      reason: "unreadable_intake",
    });
  });

  it("fails closed when aggregated main issue data is inconsistent", async () => {
    const { analyses } = JSON.parse(await fixture("sonar-analyses.json"));
    analyses[0].date = "2026-12-18T16:50:30+0000";
    const issue = JSON.parse(await fixture("sonar-issue-fixed.json"));
    const malformed = {
      project,
      analyses: async () => ({ analyses }),
      issue: async () => issue,
      mainIssues: async () => ({ total: 1, issues: [] }),
    } as unknown as ReturnType<typeof createSonar>;
    await expect(
      confirmMerge(
        {
          merge_sha: analyses[0].revision,
          merged_at: new Date(at).toISOString(),
          pr_number: 1,
        },
        issue.issues[0].key,
        malformed,
        clock(at + 20 * 60_000),
        async () => {},
        false,
        undefined,
        new Set([issue.issues[0].key]),
      ),
    ).resolves.toMatchObject({
      confirm: "unconfirmed",
      reason: "unreadable_main_issues",
    });
  });

  it("does not confirm against a main-analysis snapshot that changes during confirmation", async () => {
    const fixtureAnalyses = JSON.parse(
      await fixture("sonar-analyses.json"),
    ).analyses;
    const issue = JSON.parse(await fixture("sonar-issue-fixed.json"));
    let analysisRead = 0;
    const sonar = createSonar(project, async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("project_analyses")) {
        analysisRead += 1;
        const changed = structuredClone(fixtureAnalyses);
        if (analysisRead % 2 === 0)
          changed[0].date = "2026-12-18T16:51:00+0000";
        return Response.json({ analyses: changed });
      }
      if (url.searchParams.has("issues")) return Response.json(issue);
      return Response.json({
        total: 0,
        p: 1,
        ps: 500,
        paging: { pageIndex: 1, pageSize: 500, total: 0 },
        issues: [],
      });
    });
    const result = await confirmMerge(
      {
        merge_sha: fixtureAnalyses[0].revision,
        merged_at: new Date(at).toISOString(),
        pr_number: 1,
      },
      issue.issues[0].key,
      sonar,
      clock(at + 20 * 60_000),
      async () => {},
      false,
      undefined,
      new Set([issue.issues[0].key]),
    );
    expect(result).toMatchObject({
      confirm: "unconfirmed",
      reason: "main_analysis_timeout",
    });
  });

  it("persists an unconfirmed outcome before announcing the irreversible merge stop", async () => {
    const order: string[] = [];
    const timer = clock(at + 46 * 60_000);
    const result = await confirmMerge(
      {
        merge_sha: "775e3fbb9b712200774a455d847a997b04727a08",
        merged_at: new Date(at).toISOString(),
        pr_number: 4,
      },
      "missing",
      createSonar(project, async () => {
        throw new Error("Unexpected request");
      }),
      timer,
      async (event) => {
        order.push(event);
      },
      false,
      async (result) => {
        order.push(result.reason);
      },
    );
    expect(result.confirm).toBe("unconfirmed");
    expect(order).toEqual(["main_analysis_timeout", "merging.stopped"]);
  });

  it("resumes in the hold phase and stops at the original 45-minute deadline", async () => {
    const timer = clock(at + 44 * 60_000);
    const events: string[] = [];
    const result = await confirmMerge(
      {
        merge_sha: "775e3fbb9b712200774a455d847a997b04727a08",
        merged_at: new Date(at).toISOString(),
        pr_number: 4,
      },
      "missing",
      createSonar(project, async () => new Response('{"analyses":[]}')),
      timer,
      async (event) => {
        events.push(event);
      },
    );
    expect(result).toMatchObject({ confirm: "unconfirmed", analysis: null });
    expect(timer.now()).toBe(at + 45 * 60_000);
    expect(events).toEqual(["merge.hold", "merging.stopped"]);

    const { analyses } = JSON.parse(await fixture("sonar-analyses.json"));
    const [analysis] = analyses;
    expect(
      mainSnapshot({ analyses }, "2224255c4acc594d734cef0bbc83360452a67983"),
    ).toBeNull();
    expect(() =>
      mainSnapshot(
        { analyses: [analysis, { ...analysis, date: "2026-12-19T10:00:00Z" }] },
        analysis.revision,
      ),
    ).toThrow("Duplicate Sonar analysis keys");
    expect(() =>
      mainSnapshot(
        { analyses: [analysis, { ...analysis, key: analyses[1].key }] },
        analysis.revision,
      ),
    ).toThrow("Ambiguous main analysis revision");
    analysis.date = "2026-12-18T16:50:30+0000";
    const scenarios = [
      ["fixed", "FIXED", "confirmed"],
      ["open", "OPEN", "unconfirmed"],
      ["unknown", "unknown_issue", "unconfirmed"],
      ["new", "new_main_issues", "unconfirmed"],
      ["FALSE_POSITIVE", "FALSE_POSITIVE", "unconfirmed"],
      ["ACCEPTED", "ACCEPTED", "unconfirmed"],
    ];
    for (const [sample, reason, confirm] of scenarios) {
      const stored = ["fixed", "new"].includes(sample!)
        ? "sonar-issue-fixed.json"
        : sample === "unknown"
          ? "sonar-issue-unknown.json"
          : "sonar-issue-open.json";
      const issue = JSON.parse(await fixture(stored));
      if (sample === "FALSE_POSITIVE" || sample === "ACCEPTED")
        issue.issues[0].issueStatus = sample;
      const projectKey = issue.issues[0]?.project ?? project;
      const findIssue = issue.issues[0]?.key ?? "missing";
      const arrival = clock(at + 20 * 60_000);
      const table: string[] = [];
      const facts = createSonar(projectKey, async (input) => {
        const url = new URL(String(input));
        if (url.pathname.includes("project_analyses"))
          return Response.json({ analyses });
        if (url.searchParams.has("issues")) return Response.json(issue);
        if (url.pathname.endsWith("/issues/search")) {
          const total = sample === "new" ? 1 : 0;
          return Response.json({
            total,
            p: 1,
            ps: 500,
            paging: { pageIndex: 1, pageSize: 500, total },
            issues: total ? [{ key: "unknown-new-key" }] : [],
          });
        }
        return new Response(
          await fixture(
            sample === "new"
              ? "sonar-issue-open.json"
              : "sonar-pr-issues-none.json",
          ),
        );
      });
      const outcome = await confirmMerge(
        {
          merge_sha: analysis.revision,
          merged_at: new Date(at).toISOString(),
          pr_number: 4,
        },
        findIssue,
        facts,
        arrival,
        async (event) => {
          table.push(event);
        },
        false,
        undefined,
        new Set([findIssue]),
      );
      expect(outcome).toMatchObject({
        confirm,
        reason,
        scope: "main",
        analysis_id: analysis.key,
      });
      expect(table).toEqual([
        "merge.hold",
        confirm === "confirmed" ? "merge.hold_ended" : "merging.stopped",
      ]);
      expect(arrival.sleep).not.toHaveBeenCalled();
    }
    const matched = {
      merge_sha: analysis.revision,
      merged_at: new Date(at).toISOString(),
      pr_number: 4,
    };
    const brokenIssues = createSonar(project, async (input) => {
      if (new URL(String(input)).pathname.includes("project_analyses"))
        return Response.json({ analyses });
      return new Response("Unavailable", { status: 503 });
    });
    const notices: string[] = [];
    await expect(
      confirmMerge(
        matched,
        "missing",
        brokenIssues,
        clock(),
        async (_event, reason) => {
          notices.push(reason);
        },
        false,
        undefined,
        new Set(["missing"]),
      ),
    ).resolves.toMatchObject({
      confirm: "unconfirmed",
      reason: "unreadable_main_issues",
      analysis_id: analysis.key,
    });
    expect(notices).toEqual(["unreadable_main_issues"]);
    await expect(
      confirmMerge(
        matched,
        "missing",
        brokenIssues,
        clock(at - 1),
        async () => {},
      ),
    ).rejects.toThrow("Invalid GitHub merge time");
  });
});

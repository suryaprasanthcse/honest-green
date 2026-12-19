import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitLocal } from "../fixer/worktree.js";
import type { Execute } from "../tools/github.js";
import type { SonarService } from "../tools/sonar-check.js";
import { readFixture } from "./inputs.js";

export const fork = "local-evaluation/arrow";
export const identity = {
  name: "Local Evaluation",
  email: "evaluation@local.invalid",
};
export const ghProgram = "/unused/local-gh";
export const when = "2026-12-19T10:00:00Z";
export const clock = {
  now: () => Date.parse(when),
  sleep: async () => {
    throw new Error("Unexpected local analysis poll");
  },
};

export async function serviceFixtures() {
  const [pr, ref, checks, empty, list] = await Promise.all([
    readFixture<{
      headRefName: string;
      state: string;
      headRepositoryOwner: object;
    }>("services/gh-pr-closed"),
    readFixture<{ object: object }>("services/gh-ref-master"),
    readFixture<Record<string, unknown>>("services/sonar-gate-ok"),
    readFixture<Record<string, unknown>>("services/sonar-pr-issues-none"),
    readFixture<{ pullRequests: Array<{ commit: object }> }>(
      "services/sonar-pr-list-arrow",
    ),
  ]);
  return { pr, ref, checks, empty, analysis: list.pullRequests[0]! };
}

type Fixtures = Awaited<ReturnType<typeof serviceFixtures>>;
const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
const rejected = (stderr: string) => ({ code: 1, stdout: "", stderr });
const flag = (args: string[], key: string) => args[args.indexOf(key) + 1]!;
const mainRef = "refs/heads/master";
const gitIdentity = {
  GIT_AUTHOR_NAME: identity.name,
  GIT_COMMITTER_NAME: identity.name,
  GIT_AUTHOR_EMAIL: identity.email,
  GIT_COMMITTER_EMAIL: identity.email,
  GIT_AUTHOR_DATE: when,
  GIT_COMMITTER_DATE: when,
};

export async function readMergeStatus(root: string, base: string) {
  const ref = await gitLocal([
    "--git-dir",
    join(root, "remote.git"),
    "rev-parse",
    "--verify",
    mainRef,
  ]).catch(() => null);
  return ref !== null && ref.toString().trim() !== base;
}

export async function localServices(
  root: string,
  repository: string,
  base: string,
  project: string,
  fixtures: Fixtures,
) {
  const bare = join(root, "remote.git");
  const git = async (args: string[], env?: Record<string, string>) =>
    (await gitLocal(["--git-dir", bare, ...args], env)).toString().trimEnd();
  await gitLocal(["init", "--bare", "--template=", "--", bare]);
  await git(["fetch", "--no-tags", "--", repository, `${base}:${mainRef}`]);
  const remote = {
    pr: {
      ...fixtures.pr,
      headRepositoryOwner: {
        ...fixtures.pr.headRepositoryOwner,
        login: fork.split("/")[0],
      },
      createdAt: when,
      url: `https://github.com/${fork}/pull/1`,
    },
    opened: false,
    mergeCalls: 0,
  };
  const pr = remote.pr;
  const headRef = () => `refs/heads/${pr.headRefName}`;
  const readRef = (ref: string) => git(["rev-parse", "--verify", ref]);
  const refresh = async () => ({ ...pr, headRefOid: await readRef(headRef()) });

  async function squash(args: string[]) {
    remote.mergeCalls++;
    const head = await readRef(headRef());
    if (head !== flag(args, "--match-head-commit") || pr.state !== "OPEN")
      return rejected("Pull request no longer matches");
    const parent = await readRef(mainRef);
    const tree = await readRef(`${head}^{tree}`);
    const sha = await git(
      [
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        flag(args, "--subject"),
        "-m",
        flag(args, "--body"),
      ],
      gitIdentity,
    );
    await git(["update-ref", mainRef, sha, parent]);
    Object.assign(pr, {
      state: "MERGED",
      mergeCommit: { oid: sha },
      mergedAt: when,
    });
    return ok(null);
  }

  async function api(endpoint: string) {
    if (endpoint === `repos/${fork}/git/ref/heads/master`)
      return ok({
        ...fixtures.ref,
        url: `https://api.github.com/repos/${fork}/git/refs/heads/master`,
        object: { ...fixtures.ref.object, sha: await readRef(mainRef) },
      });
    const sha = endpoint.slice(`repos/${fork}/git/commits/`.length);
    if (
      endpoint !== `repos/${fork}/git/commits/${sha}` ||
      !/^[a-f0-9]{40}$/u.test(sha)
    )
      throw new Error("Unknown local GitHub API request");
    const [parents, ...message] = (
      await git(["show", "-s", "--format=%P%n%B", sha])
    ).split("\n");
    return ok({
      sha,
      parents: parents!.split(" "),
      message: message.join("\n"),
    });
  }

  const execute: Execute = async (program, args) => {
    if (program !== ghProgram) {
      const refspec = args.at(-1)!;
      if (
        !args.includes("push") ||
        !args.includes(`https://github.com/${fork}.git`)
      )
        throw new Error("Unexpected local Git push request");
      await gitLocal(["--git-dir", repository, "push", "--", bare, refspec]);
      return ok(null);
    }
    if (args[0] === "api") return api(args[5]!);
    switch (args[1]) {
      case "list":
        return ok(remote.opened ? [await refresh()] : []);
      case "view":
        return ok(await refresh());
      case "create":
        Object.assign(pr, {
          state: "OPEN",
          headRefName: flag(args, "--head"),
          title: flag(args, "--title"),
          body: flag(args, "--body"),
        });
        remote.opened = true;
        return ok(null);
      case "merge":
        return squash(args);
      default:
        throw new Error("Unknown local GitHub command");
    }
  };

  const sonar: SonarService = {
    project,
    prs: async () => ({
      pullRequests: [
        {
          ...fixtures.analysis,
          branch: pr.headRefName,
          analysisDate: when,
          url: pr.url,
          commit: {
            ...fixtures.analysis.commit,
            sha: await readRef(headRef()),
          },
        },
      ],
    }),
    gate: async () => fixtures.checks,
    prIssues: async () => fixtures.empty,
    analyses: noMainAnalysis,
    issue: noMainAnalysis,
    mainIssues: noMainAnalysis,
  };

  async function pushMutation(patch: string) {
    const path = join(root, "next.diff");
    await writeFile(path, patch, { mode: 0o600 });
    const env = { ...gitIdentity, GIT_INDEX_FILE: join(root, "next-index") };
    const local = async (args: string[]) =>
      (await gitLocal(["--git-dir", repository, ...args], env))
        .toString()
        .trimEnd();
    const head = await readRef(headRef());
    await local(["read-tree", head]);
    await local([
      "apply",
      "--cached",
      "--binary",
      "--whitespace=nowarn",
      "--",
      path,
    ]);
    const tree = await local(["write-tree"]);
    const next = await local([
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "Update pull request",
    ]);
    await local(["push", "--", bare, `${next}:${headRef()}`]);
  }

  return {
    execute,
    sonar,
    pushMutation,
    merged: async () => (await readRef(mainRef)) !== base,
    mergeCalls: () => remote.mergeCalls,
  };
}

async function noMainAnalysis(): Promise<never> {
  throw new Error("Main analysis is outside local simulation");
}

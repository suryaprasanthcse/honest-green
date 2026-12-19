import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { loadSecrets } from "../config/secrets.js";
import { isDigest, isObject } from "../store/canonical-json.js";
import { isCommitSha } from "../store/evidence-types.js";
import {
  decode,
  forkName,
  list,
  positive,
  text,
  timestamp,
} from "../gatekeeper/schema.js";
import { strictJson } from "../gatekeeper/strict-json.js";

export type Execute = (
  program: string,
  args: string[],
  env: Record<string, string>,
) => Promise<{ code: number; stdout: string; stderr: string }>;
const executeChild: Execute = (program, args, env) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      { env, cwd: env.GH_CONFIG_DIR, timeout: 60_000, maxBuffer: 8_000_000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number")
          reject(new Error("GitHub command did not complete"));
        else resolve({ code: (error?.code as number) ?? 0, stdout, stderr });
      },
    );
    child.stdin?.end();
  });

interface GithubOptions {
  fork: string;
  runFork: string;
  mode: "merge" | "watch";
  envFile?: string;
  token?: () => string | undefined;
  execute?: Execute;
  gh?: string;
  git?: string;
}
export function forkTarget(runFork: string, target: string) {
  if (
    !forkName(runFork) ||
    target !== runFork ||
    target.toLowerCase().includes("arrow-py")
  )
    throw new Error("Refusing repository outside the run fork");
  return target;
}
const branchPattern = /^hg\/[a-f0-9]{4}\/[a-f0-9]{12}$/u;
function branchName(value: string) {
  if (!branchPattern.test(value)) throw new Error("Invalid task branch");
  return value;
}
const prFields =
  "baseRefName,body,createdAt,headRefName,headRefOid,headRepositoryOwner,isCrossRepository,mergeCommit,mergedAt,number,state,title,url";
export type PullRequest = ReturnType<typeof parsePr>;
function mergeFields(row: Record<string, unknown>) {
  if (row.state === "MERGED")
    return {
      mergeSha: decode(isCommitSha, decode(isObject, row.mergeCommit).oid),
      mergedAt: decode(timestamp, row.mergedAt),
    };
  if (row.mergeCommit !== null || row.mergedAt !== null)
    throw new Error("Invalid unmerged PR fields");
  return { mergeSha: null, mergedAt: null };
}
function parsePr(value: unknown, fork: string) {
  const row = decode(isObject, value);
  const { state, baseRefName, isCrossRepository } = row;
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")
    throw new Error("Unknown GitHub PR state");
  const number = decode(positive, row.number);
  const url = `https://github.com/${fork}/pull/${number}`;
  const owner = decode(isObject, row.headRepositoryOwner);
  if (
    row.url !== url ||
    baseRefName !== "master" ||
    isCrossRepository !== false ||
    owner.login !== fork.split("/")[0]
  )
    throw new Error("GitHub PR does not belong to the run fork");
  return {
    ...mergeFields(row),
    state,
    number,
    url,
    body: decode(text, row.body),
    title: decode(text, row.title),
    createdAt: decode(timestamp, row.createdAt),
    branch: decode(text, row.headRefName),
    head: decode(isCommitSha, row.headRefOid),
  };
}
function credentialHelper(program: string) {
  if (!isAbsolute(program) || !/^[\w./-]+$/u.test(program))
    throw new Error(
      "Use an absolute executable path without shell metacharacters",
    );
  return `!${program} auth git-credential`;
}

function findGh() {
  for (const entry of (process.env.PATH ?? "").split(":").filter(isAbsolute)) {
    const candidate = join(entry, "gh");
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  throw new Error(
    "GitHub CLI (gh) not found in absolute PATH entries; use --gh",
  );
}

function makeInvoker(
  options: GithubOptions,
  configDir: string,
  token: string | undefined,
) {
  const gh = options.gh ?? findGh();
  const git = options.git ?? "/usr/bin/git";
  if (!isAbsolute(git)) throw new Error("Use an absolute Git executable");
  const helper = credentialHelper(gh);
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: configDir,
    XDG_CONFIG_HOME: configDir,
    GH_CONFIG_DIR: configDir,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "https",
  };
  if (token) env.GH_TOKEN = token;
  const execute = options.execute ?? executeChild;
  async function invoke(
    program: string,
    target: string,
    args: string[],
    write: boolean,
    extra: Record<string, string> = {},
  ) {
    forkTarget(options.runFork, target);
    if (write && !token)
      throw new Error("Fork token required for GitHub writes");
    if (token && args.some((arg) => arg.includes(token)))
      throw new Error("Unsafe GitHub argument");
    try {
      const result = await execute(program, args, { ...env, ...extra });
      if (token && result.stdout.includes(token))
        throw new Error("Unsafe GitHub response");
      return result;
    } catch {
      throw new Error("GitHub command failed");
    }
  }
  const target = options.fork;
  const cli = (args: string[], write = false) =>
    invoke(gh, target, [...args, "--repo", target], write);
  // gh api has no --repo flag. Its full repos/<owner>/arrow endpoint is explicit.
  const api = (suffix: string, jq?: string) =>
    invoke(
      gh,
      target,
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        `repos/${target}/${suffix}`,
        ...(jq ? ["--jq", jq] : []),
      ],
      false,
    );
  const push = (
    sha: string,
    branch: string,
    gitDir: string,
    alternate: string,
  ) =>
    invoke(
      git,
      target,
      [
        "--git-dir",
        gitDir,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        "-c",
        "credential.helper=",
        "-c",
        `credential.helper=${helper}`,
        "push",
        `https://github.com/${target}.git`,
        `${sha}:refs/heads/${branch}`,
      ],
      true,
      { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate },
    );
  return { cli, api, push };
}

function success(result: Awaited<ReturnType<Execute>>) {
  if (result.code !== 0) throw new Error("GitHub command failed");
  return result.stdout;
}

async function isolatedGitDir(dir: string) {
  await mkdir(dir, { mode: 0o700 });
  await mkdir(join(dir, "objects"));
  await mkdir(join(dir, "refs"));
  await writeFile(join(dir, "HEAD"), "ref: refs/heads/master\n", {
    flag: "wx",
  });
}

function github(
  options: GithubOptions,
  folder: string,
  token: string | undefined,
) {
  const target = forkTarget(options.runFork, options.fork);
  const { cli, api, push } = makeInvoker(
    options,
    join(folder, "config"),
    token,
  );
  const getPr = (value: unknown) => parsePr(value, target);
  async function view(number: number) {
    decode(positive, number);
    const result = await cli([
      "pr",
      "view",
      String(number),
      "--json",
      prFields,
    ]);
    if (
      result.code === 1 &&
      result.stderr.includes("Could not resolve to a PullRequest")
    )
      return null;
    const pr = getPr(strictJson(success(result)));
    if (pr.number !== number) throw new Error("Wrong GitHub PR number");
    return pr;
  }
  const base = {
    async main() {
      const raw = decode(
        isObject,
        strictJson(success(await api("git/ref/heads/master"))),
      );
      const object = decode(isObject, raw.object);
      if (
        raw.ref !== "refs/heads/master" ||
        object.type !== "commit" ||
        raw.url !==
          `https://api.github.com/repos/${target}/git/refs/heads/master`
      )
        throw new Error("Wrong GitHub main ref");
      return decode(isCommitSha, object.sha);
    },
    view,
    async find(branch: string) {
      const result = await cli([
        "pr",
        "list",
        "--head",
        branchName(branch),
        "--state",
        "all",
        "--limit",
        "2",
        "--json",
        prFields,
      ]);
      const matches = decode(list(isObject), strictJson(success(result)));
      if (matches.length > 1) throw new Error("Duplicate GitHub pull requests");
      if (!matches.length) return null;
      const found = getPr(matches[0]);
      if (found.branch !== branch) throw new Error("Wrong GitHub PR branch");
      return found;
    },
    async create(branch: string, title: string, body: string) {
      const result = await cli(
        [
          "pr",
          "create",
          "--base",
          "master",
          "--head",
          branchName(branch),
          "--title",
          title,
          "--body",
          body,
        ],
        true,
      );
      success(result);
    },
    async push(branch: string, head: string, repository: string) {
      branchName(branch);
      decode(isCommitSha, head);
      const alternate = join(repository, "objects");
      if (
        !isAbsolute(repository) ||
        alternate.includes(":") ||
        (await realpath(alternate)) !== alternate
      )
        throw new Error("Invalid captured Git object directory");
      const dir = join(folder, "git");
      await isolatedGitDir(dir);
      success(await push(head, branch, dir, alternate));
    },
    async commit(sha: string) {
      decode(isCommitSha, sha);
      const raw = decode(
        isObject,
        strictJson(
          success(
            await api(
              `git/commits/${sha}`,
              "{sha,message,parents:[.parents[].sha],committer}",
            ),
          ),
        ),
      );
      if (raw.sha !== sha) throw new Error("Wrong GitHub commit");
      return {
        message: decode(text, raw.message),
        parents: decode(list(isCommitSha), raw.parents),
      };
    },
    async comments(number: number) {
      decode(positive, number);
      const raw = decode(
        isObject,
        strictJson(
          success(
            await cli([
              "pr",
              "view",
              String(number),
              "--json",
              "number,comments",
            ]),
          ),
        ),
      );
      if (raw.number !== number) throw new Error("Wrong GitHub comments PR");
      return decode(list(isObject), raw.comments).map((row) =>
        decode(text, row.body),
      );
    },
    async comment(number: number, body: string) {
      success(
        await cli(
          ["pr", "comment", String(decode(positive, number)), "--body", body],
          true,
        ),
      );
    },
    async close(number: number) {
      success(
        await cli(["pr", "close", String(decode(positive, number))], true),
      );
    },
  };
  if (options.mode !== "merge") return base;
  return Object.assign(base, {
    async merge(number: number, head: string, subject: string, key: string) {
      if (!isDigest(key) || !isCommitSha(head) || !positive(number))
        throw new Error("Invalid squash input");
      success(
        await cli(
          [
            "pr",
            "merge",
            String(number),
            "--squash",
            "--match-head-commit",
            head,
            "--subject",
            subject,
            "--body",
            `Honest-Green-Key: ${key}`,
          ],
          true,
        ),
      );
    },
  });
}
export type Github = ReturnType<typeof github> & {
  merge?: (
    number: number,
    head: string,
    subject: string,
    key: string,
  ) => Promise<void>;
};

export async function withGithub<T>(
  options: GithubOptions,
  run: (client: Github) => Promise<T>,
) {
  forkTarget(options.runFork, options.fork);
  if (options.mode !== "merge" && options.mode !== "watch")
    throw new Error("Invalid GitHub mode");
  const folder = await mkdtemp(join(tmpdir(), "hg-github-"));
  try {
    await mkdir(join(folder, "config"), { mode: 0o700 });
    const supplied = options.token
      ? options.token()
      : loadSecrets(options.envFile ?? join(process.cwd(), ".env"))
          .GITHUB_TOKEN_FORK;
    const token = supplied && !/\s/u.test(supplied) ? supplied : undefined;
    return await run(github(options, folder, token));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

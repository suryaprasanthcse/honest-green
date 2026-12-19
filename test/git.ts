import { execFileSync, spawnSync } from "node:child_process";

type GitOptions = {
  cwd: string;
  encoding?: BufferEncoding;
};

const gitEnvironment = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "Test Committer",
  GIT_COMMITTER_EMAIL: "committer@example.invalid",
};

export function execGit(args: string[], options: GitOptions): Buffer | string {
  return execFileSync("git", args, { ...options, env: gitEnvironment });
}

export function spawnGit(args: string[], options: GitOptions) {
  return spawnSync("git", args, { ...options, env: gitEnvironment });
}

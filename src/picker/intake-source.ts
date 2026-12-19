import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { policy } from "../config/policy.js";
import { sha256 } from "../store/canonical-json.js";
import type { RunStore } from "../store/run-store.js";
import type { SonarClient, SonarResponse } from "./sonar-client.js";

export const intakeFolder = "01-intake";
export type SourceOptions = {
  fork: string;
  projectKey: string;
  from?: string;
  token?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
type Raw = SonarResponse<unknown>;
type Saved = {
  pages: Raw[];
  profile: Raw;
  analysis: Raw;
  branches: Raw;
  githubMain?: Raw;
};
export type IntakeSource = ReturnType<typeof verifySource>;
const pageName = (page: number) => `page-${String(page).padStart(3, "0")}.json`;
const shaPattern = /^[a-f0-9]{40}$/u;

export async function savedFolder(folder: string): Promise<Saved> {
  const names = await readdir(folder);
  const pagesFound = names.filter((name) =>
    /^page-\d+\.json$/u.test(name),
  ).length;
  if (!pagesFound) throw new Error("No saved issue pages found");
  async function read(name: string): Promise<Raw> {
    const bytes = await readFile(join(folder, name));
    return {
      bytes,
      value: JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ),
    };
  }
  const [pages, profile, analysis, branches, githubMain] = await Promise.all([
    Promise.all(
      Array.from({ length: pagesFound }, (_, i) => read(pageName(i + 1))),
    ),
    read("profile.json"),
    read("analysis.json"),
    read("branches.json"),
    names.includes("github-main.json") ? read("github-main.json") : undefined,
  ]);
  return {
    pages,
    profile,
    analysis,
    branches,
    ...(githubMain ? { githubMain } : {}),
  };
}
export function profileName(raw: unknown): string | null {
  const obj = raw as {
    component?: { measures?: Array<{ metric?: string; value?: string }> };
  };
  const text = obj?.component?.measures?.find(
    (measure) => measure.metric === "quality_profiles",
  )?.value;
  if (typeof text !== "string") return null;
  try {
    const values: Array<{ language?: string; name?: string }> =
      JSON.parse(text);
    return values.find((entry) => entry.language === "py")?.name ?? null;
  } catch {
    return null;
  }
}
function analysisRevision(raw: unknown): string | undefined {
  return (raw as { analyses?: Array<{ revision?: string }> })?.analyses?.[0]
    ?.revision;
}
function branchRevision(raw: unknown): string | undefined {
  const obj = raw as {
    branches?: Array<{
      name?: string;
      isMain?: boolean;
      commit?: { sha?: string };
    }>;
  };
  return obj?.branches?.find(
    (entry) => entry.name === policy.mainBranch && entry.isMain,
  )?.commit?.sha;
}
function githubRevision(raw: unknown): string {
  const sha = (raw as { sha?: string })?.sha;
  if (typeof sha !== "string" || !shaPattern.test(sha))
    throw new Error("GitHub main response has no commit SHA");
  return sha;
}
function pageTotal(value: unknown): number {
  const obj = value as { total?: number; paging?: { total?: number } };
  const total = obj?.paging?.total ?? obj?.total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
    throw new Error("Sonar response is missing a valid total");
  return total;
}
function pageLength(value: unknown): number {
  const issues = (value as { issues?: unknown[] })?.issues;
  if (!Array.isArray(issues))
    throw new Error("Sonar response has no issue array");
  return issues.length;
}
export function verifySource(saved: Saved) {
  const analysisSha = analysisRevision(saved.analysis.value);
  const forkSha = saved.githubMain && githubRevision(saved.githubMain.value);
  if (
    !analysisSha ||
    !shaPattern.test(analysisSha) ||
    analysisSha !== branchRevision(saved.branches.value) ||
    (forkSha && analysisSha !== forkSha)
  )
    throw new Error("Saved analysis does not match saved master commit");
  const profile = profileName(saved.profile.value);
  if (profile !== policy.expectedPythonProfile)
    throw new Error(
      "Saved Python quality profile is not Sonar way comprehensive",
    );
  const total = pageTotal(saved.pages[0]!.value);
  if (saved.pages.some((page) => pageTotal(page.value) !== total))
    throw new Error("Saved page total is inconsistent");
  const count = saved.pages.reduce(
    (sum, page) => sum + pageLength(page.value),
    0,
  );
  if (count !== total)
    throw new Error(
      `Saved page issue count ${count} does not match total ${total}`,
    );
  return {
    saved,
    total,
    analysisSha,
    profile,
    pageHashes: saved.pages.map((page) => sha256(page.bytes)),
  };
}
async function stablePages(
  client: SonarClient,
  project: string,
): Promise<Raw[]> {
  for (let sweep = 0; sweep < policy.maxPageRetries; sweep += 1) {
    const first = await client.getIssues(project, 1);
    const total = pageTotal(first.value);
    const pages = [first];
    for (let page = 2; page <= Math.ceil(total / policy.pageSize); page += 1)
      pages.push(await client.getIssues(project, page));
    if (pages.every((page) => pageTotal(page.value) === total)) return pages;
  }
  throw new Error(
    "Issue total changed between pages after three intake sweeps",
  );
}
async function getGithubMain(
  fork: string,
  fetcher: typeof fetch,
  sleep: NonNullable<SourceOptions["sleep"]>,
): Promise<Raw> {
  const parts = fork.split("/");
  if (
    parts.length !== 2 ||
    parts.some(
      (part) =>
        !/^[A-Za-z0-9_.-]+$/u.test(part) || part === "." || part === "..",
    )
  )
    throw new Error("Fork must be owner/repository");
  const url = `https://api.github.com/repos/${parts.map(encodeURIComponent).join("/")}/commits/${policy.mainBranch}`;
  const { getJson } = await import("./sonar-client.js");
  return getJson(
    () =>
      fetcher(url, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "honest-green-nightshift",
        },
      }),
    sleep,
    "GitHub",
    (status) => new Error(`GitHub main lookup failed with HTTP ${status}`),
  );
}
async function matchingAnalysis(
  client: SonarClient,
  project: string,
  sha: string,
  sleep: NonNullable<SourceOptions["sleep"]>,
): Promise<Raw> {
  let remaining = policy.analysisTimeoutMs as number;
  const deadline = performance.now() + remaining;
  while (true) {
    const analysis = await client.getAnalyses(project);
    if (analysisRevision(analysis.value) === sha) return analysis;
    const wait = Math.min(
      policy.analysisPollMs,
      remaining,
      deadline - performance.now(),
    );
    if (wait <= 0)
      throw new Error(
        "Sonar analysis commit did not match fork master within 15 minutes",
      );
    await sleep(wait);
    remaining -= wait;
  }
}

export async function readIntakeSource(
  options: SourceOptions,
): Promise<IntakeSource> {
  if (options.from) return verifySource(await savedFolder(options.from));
  const fetcher = options.fetch ?? fetch;
  const sleep =
    options.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { createSonarClient } = await import("./sonar-client.js");
  const client = createSonarClient({
    fetch: fetcher,
    sleep,
    ...(options.token ? { token: options.token } : {}),
  });
  const project = options.projectKey;
  const pages = await stablePages(client, project);
  const [profile, branches] = await Promise.all([
    client.getProfile(project),
    client.getBranches(project),
  ]);
  if (profileName(profile.value) !== policy.expectedPythonProfile)
    throw new Error("Python quality profile is not Sonar way comprehensive");
  const githubMain = await getGithubMain(options.fork, fetcher, sleep);
  const analysis = await matchingAnalysis(
    client,
    project,
    githubRevision(githubMain.value),
    sleep,
  );
  return verifySource({ pages, profile, analysis, branches, githubMain });
}

export async function saveSource(store: RunStore, saved: Saved): Promise<void> {
  for (const [index, page] of saved.pages.entries())
    await store.writeRawArtifact(
      `${intakeFolder}/${pageName(index + 1)}`,
      page.bytes,
    );
  for (const key of ["profile", "analysis", "branches"] as const)
    await store.writeRawArtifact(
      `${intakeFolder}/${key}.json`,
      saved[key].bytes,
    );
  if (saved.githubMain)
    await store.writeRawArtifact(
      `${intakeFolder}/github-main.json`,
      saved.githubMain.bytes,
    );
}

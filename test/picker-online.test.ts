import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { intake } from "../src/picker/intake.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const source = (name: string) =>
  readFileSync(join(process.cwd(), "test/fixtures/sonar", name));

describe("online intake with captured public answers", () => {
  it("reads Sonar and GitHub only, validates profile/revision, and persists raw bodies", async () => {
    const root = mkdtempSync(join(tmpdir(), "picker-online-"));
    dirs.push(root);
    const revision = "2224255c4acc594d734cef0bbc83360452a67983";
    const calls: string[] = [];
    const responses: Record<string, Buffer> = {
      "/api/issues/search": source("issues-p1.json"),
      "/api/measures/component": source("profiles.json"),
      "/api/project_analyses/search": source("analyses.json"),
      "/api/project_branches/list": source("branches.json"),
    };
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      calls.push(url.origin + url.pathname);
      if (url.origin === "https://api.github.com")
        return new Response(JSON.stringify({ sha: revision }), { status: 200 });
      const body = responses[url.pathname];
      return body
        ? new Response(body, { status: 200 })
        : new Response("missing", { status: 404 });
    }) as unknown as typeof fetch;
    const result = await intake({
      fork: "suryaprasanthcse/arrow",
      projectKey: "suryaprasanthcse_arrow",
      stdinClosed: true,
      runId: "20261220T001000-a444",
      runDir: join(root, "runs/one"),
      token: "not-a-real-secret",
      knownValues: ["not-a-real-secret"],
      fetch: fetcher,
      sleep: async () => undefined,
    });
    expect(result.total).toBe(167);
    expect(result.queue).toHaveLength(54);
    expect(new Set(calls.map((value) => new URL(value).origin))).toEqual(
      new Set(["https://sonarcloud.io", "https://api.github.com"]),
    );
    expect(calls).toContain(
      "https://api.github.com/repos/suryaprasanthcse/arrow/commits/master",
    );
    expect(
      readFileSync(join(root, "runs/one/01-intake/page-001.json")),
    ).toEqual(source("issues-p1.json"));
    expect(
      readFileSync(join(root, "runs/one/01-intake/github-main.json"), "utf8"),
    ).toContain(revision);
  });

  it("retries GitHub HTTP errors on the Sonar schedule", async () => {
    const root = mkdtempSync(join(tmpdir(), "picker-retry-"));
    dirs.push(root);
    const waits: number[] = [];
    let githubCalls = 0;
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.host === "api.github.com") {
        githubCalls += 1;
        if (githubCalls < 4)
          return new Response("not available", { status: 503 });
        return Response.json({
          sha: "2224255c4acc594d734cef0bbc83360452a67983",
        });
      }
      const name = {
        search: "issues-p1.json",
        component: "profiles.json",
        list: "branches.json",
      }[url.pathname.split("/").at(-1)!];
      return new Response(
        source(
          url.pathname.includes("project_analyses") ? "analyses.json" : name!,
        ),
      );
    };
    await intake({
      stdinClosed: true,
      fork: "owner/repo",
      projectKey: "suryaprasanthcse_arrow",
      runDir: root,
      fetch: fetcher,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([5000, 20000, 60000]);
  });
});

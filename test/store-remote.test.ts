import { describe, expect, it, vi } from "vitest";
import { createRemoteEvidence } from "../src/store/remote-evidence.js";
import { at, base, head, merged, mergeKey } from "./fixtures/wp2-evidence.js";

const scope = {
  fork: "some/arrow",
  branch: "release/arrow",
  start: base,
  end: merged,
};
const ref = {
  project: "some_arrow",
  scope: "main" as const,
  id: "analysis",
  branch: scope.branch,
};
const payload = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("read-only evidence adapter using injected fetch", () => {
  it("walks the configured first-parent span and parses merge and analysis records", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    fetch.mockResolvedValueOnce(payload({ commit: { sha: head } }));
    fetch.mockResolvedValueOnce(
      payload({
        sha: head,
        parents: [{ sha: merged }],
        commit: { message: "later" },
      }),
    );
    fetch.mockResolvedValueOnce(
      payload({
        sha: merged,
        parents: [{ sha: base }, { sha: head }],
        commit: { message: `Fix\n\nHonest-Green-Key: ${mergeKey}` },
      }),
    );
    fetch.mockResolvedValueOnce(
      payload({
        number: 1,
        head: { sha: head },
        body: "body",
        created_at: at(1),
        merged_at: at(2),
        merge_commit_sha: merged,
      }),
    );
    fetch.mockResolvedValueOnce(
      payload({
        pullRequests: [
          {
            commit: { sha: head },
            key: "1",
            analysisId: "analysis",
            analysisDate: at(1),
          },
        ],
      }),
    );
    fetch.mockResolvedValueOnce(
      payload({
        analyses: Array.from({ length: 100 }, () => ({ key: "other" })),
      }),
    );
    fetch.mockResolvedValueOnce(
      payload({
        analyses: [{ key: "analysis", revision: merged, date: at(3) }],
      }),
    );
    const evidence = createRemoteEvidence({
      fetch,
      githubToken: "fake-github-test",
      sonarToken: "fake-sonar-test",
    });
    expect(await evidence.mainCommits(scope)).toEqual([
      { sha: merged, message: expect.stringContaining(mergeKey) },
    ]);
    expect(
      await evidence.pullRequest({ fork: scope.fork, number: 1 }),
    ).toMatchObject({ mergeSha: merged, mergedAt: at(2) });
    expect(
      await evidence.analysis({ ...ref, scope: "pr", prNumber: 1 }),
    ).toEqual({ id: "analysis", revision: head, time: at(1) });
    expect(await evidence.analysis(ref)).toEqual({
      id: "analysis",
      revision: merged,
      time: at(3),
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining("/branches/release%2Farrow"),
      expect.stringContaining(`/commits/${head}`),
      expect.stringContaining(`/commits/${merged}`),
      expect.stringContaining("/pulls/1"),
      expect.stringContaining(
        "/api/project_pull_requests/list?project=some_arrow",
      ),
      expect.stringContaining("p=1&ps=100"),
      expect.stringContaining("p=2&ps=100"),
    ]);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      redirect: "error",
      headers: { Authorization: "Bearer fake-github-test" },
    });
    expect(fetch.mock.calls[4]?.[1]).toMatchObject({
      redirect: "error",
      headers: { Authorization: "Bearer fake-sonar-test" },
    });
  });

  it("fails closed on unavailable, malformed and unrelated server evidence", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const evidence = createRemoteEvidence({ fetch });
    fetch.mockResolvedValueOnce(payload({ secret: "do not print" }, 503));
    await expect(evidence.mainCommits(scope)).rejects.toThrow("HTTP 503");
    fetch.mockResolvedValueOnce(payload([]));
    await expect(evidence.mainCommits(scope)).rejects.toThrow(
      "Invalid evidence response",
    );
    fetch
      .mockResolvedValueOnce(payload({ commit: { sha: head } }))
      .mockResolvedValueOnce(
        payload({
          sha: head,
          parents: [],
          commit: { message: "unrelated root" },
        }),
      );
    await expect(evidence.mainCommits(scope)).rejects.toThrow(
      "not on the configured",
    );
    fetch.mockResolvedValueOnce(
      payload({
        number: 1,
        head: { sha: head },
        body: "body",
        created_at: at(1),
        merged_at: null,
      }),
    );
    expect(
      await evidence.pullRequest({ fork: scope.fork, number: 1 }),
    ).toMatchObject({ mergeSha: null, mergedAt: null });
    fetch.mockResolvedValueOnce(
      payload({ analyses: [{ key: "analysis", date: at(3) }] }),
    );
    expect(await evidence.analysis(ref)).toBeNull();
    fetch.mockResolvedValueOnce(payload({ analyses: [] }));
    expect(await evidence.analysis(ref)).toBeNull();
    fetch.mockResolvedValueOnce(
      payload({ pullRequests: [{ key: "1", analysisId: "other" }] }),
    );
    expect(
      await evidence.analysis({ ...ref, scope: "pr", prNumber: 1 }),
    ).toBeNull();
    await expect(
      evidence.pullRequest({ fork: "other/..", number: 1 }),
    ).rejects.toThrow("Invalid fork");
    await expect(
      evidence.mainCommits({ ...scope, start: "not-a-sha" }),
    ).rejects.toThrow("Invalid main span");
    await expect(
      evidence.mainCommits({ ...scope, branch: "../wrong" }),
    ).rejects.toThrow("Invalid branch");
    fetch.mockResolvedValueOnce(payload({ commit: {} }));
    await expect(evidence.mainCommits(scope)).rejects.toThrow(
      "Missing main branch head",
    );
    fetch
      .mockResolvedValueOnce(payload({ commit: { sha: head } }))
      .mockResolvedValueOnce(
        payload({
          sha: head,
          commit: { message: "x" },
          parents: [{ sha: "bad" }],
        }),
      );
    await expect(evidence.mainCommits(scope)).rejects.toThrow(
      "Invalid first parent",
    );
    fetch
      .mockResolvedValueOnce(payload({ commit: { sha: head } }))
      .mockResolvedValueOnce(payload({ sha: head, commit: {} }));
    await expect(evidence.mainCommits(scope)).rejects.toThrow(
      "Invalid GitHub commit",
    );
    await expect(
      evidence.pullRequest({ fork: scope.fork, number: 0 }),
    ).rejects.toThrow("Invalid PR number");
    fetch.mockResolvedValueOnce(payload({ number: 1, head: { sha: head } }));
    await expect(
      evidence.pullRequest({ fork: scope.fork, number: 1 }),
    ).rejects.toThrow("Incomplete GitHub PR response");
    fetch.mockResolvedValueOnce(
      payload({
        number: 1,
        head: { sha: head },
        body: "body",
        created_at: at(1),
        merged_at: at(2),
      }),
    );
    await expect(
      evidence.pullRequest({ fork: scope.fork, number: 1 }),
    ).rejects.toThrow("Incomplete GitHub merge response");
    fetch.mockResolvedValueOnce(payload({}));
    await expect(
      evidence.analysis({ ...ref, scope: "pr", prNumber: 1 }),
    ).rejects.toThrow("Invalid SonarQube PR analysis");
    fetch.mockResolvedValueOnce(payload({}));
    await expect(evidence.analysis(ref)).rejects.toThrow(
      "Invalid SonarQube main analysis",
    );
    await expect(evidence.analysis({ ...ref, branch: "" })).rejects.toThrow(
      "No analysis branch configured",
    );
  });
});

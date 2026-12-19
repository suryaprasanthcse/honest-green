import { describe, expect, it, vi } from "vitest";
import {
  createSonarClient,
  SonarHttpError,
} from "../src/picker/sonar-client.js";

describe("Sonar HTTP client", () => {
  it("pages with required public API parameters and passes exact response bytes", async () => {
    const bytes = Buffer.from('{"total":0,"issues":[]}');
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://sonarcloud.io");
      expect(url.searchParams.get("ps")).toBe("500");
      expect(url.searchParams.get("p")).toBe("2");
      expect(url.searchParams.get("additionalFields")).toBe("_all");
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;
    const client = createSonarClient({
      fetch: fetcher,
      sleep: async () => undefined,
    });
    const result = await client.getIssues("project", 2);
    expect(Buffer.from(result.bytes)).toEqual(bytes);
    expect(result.value).toEqual({ total: 0, issues: [] });
  });

  it("waits 5, 20 and 60 seconds for HTTP errors and never surfaces response bodies", async () => {
    const waits: number[] = [];
    let calls = 0;
    const fetcher = vi.fn(async () => {
      calls += 1;
      return calls < 4
        ? new Response("private error", { status: 503 })
        : new Response('{"issues":[]}', { status: 200 });
    }) as unknown as typeof fetch;
    const client = createSonarClient({
      fetch: fetcher,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await client.getIssues("p", 1);
    expect(waits).toEqual([5000, 20000, 60000]);
    const failed = createSonarClient({
      fetch: (async () =>
        new Response("do-not-print", { status: 500 })) as typeof fetch,
      sleep: async () => undefined,
    });
    await expect(failed.getProfile("p")).rejects.toBeInstanceOf(SonarHttpError);
    await expect(failed.getProfile("p")).rejects.not.toThrow("do-not-print");
  });

  it("rejects a base URL that could exfiltrate credentials", () => {
    expect(() =>
      createSonarClient({
        baseUrl: "https://example.com",
        fetch,
        sleep: async () => undefined,
      }),
    ).toThrow("must be https://sonarcloud.io");
  });
});

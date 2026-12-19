import { expect, it, vi } from "vitest";
import {
  boundedFetch,
  nightClock,
  readMain,
} from "../src/workflow/services.js";

const date = "Sun, 20 Dec 2026 18:00:00 GMT";
const sha = "a".repeat(40);

it("rejects incomplete GitHub replies rather than pinning unreliable evidence", async () => {
  for (const response of [
    Response.json({ sha }, { status: 503, headers: { date } }),
    Response.json({ sha }),
    Response.json({ sha }, { headers: { date: "not a date" } }),
    Response.json(null, { headers: { date } }),
    Response.json({ sha: "not a commit" }, { headers: { date } }),
  ])
    await expect(
      readMain("fixture/arrow", async () => response),
    ).rejects.toThrow(/^GitHub main/u);
});

it.each(["outer", "request", "timeout"] as const)(
  "bounds read-only requests and cancels on %s abort",
  async (source) => {
    const request = new AbortController();
    const outer = new AbortController();
    const timeout = new AbortController();
    const fakeTimeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(timeout.signal);
    try {
      const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
        const signal = options?.signal;
        expect(signal?.aborted).toBe(false);
        const controller = { request, outer, timeout }[source];
        controller.abort(source);
        expect(signal?.reason).toBe(source);
        return Response.json({ sha });
      });
      const fetch = boundedFetch(fetcher, outer.signal);
      await fetch("https://example.invalid", {
        signal: request.signal,
        redirect: "follow",
        method: "GET",
      });
      expect(fakeTimeout).toHaveBeenCalledExactlyOnceWith(15_000);
      expect(fetcher).toHaveBeenCalledWith(
        "https://example.invalid",
        expect.objectContaining({ redirect: "error", method: "GET" }),
      );
    } finally {
      fakeTimeout.mockRestore();
    }
  },
);

it("cancels a long clock sleep without leaking an AbortError", async () => {
  const controller = new AbortController();
  const waiting = nightClock.sleep(60_000, controller.signal);
  controller.abort();
  await expect(waiting).resolves.toBeUndefined();
  await expect(nightClock.sleep(0)).resolves.toBeUndefined();
});

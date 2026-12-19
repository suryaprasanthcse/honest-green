import { expect, it, vi } from "vitest";
import {
  boundedFetch,
  nightClock,
  readClockDate,
  readMain,
} from "../src/workflow/services.js";

const date = "Sun, 20 Dec 2026 18:00:00 GMT";
const sha = "a".repeat(40);

it("reads clock Date without quota use and obtains main revision separately", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({}, { headers: { date } }))
    .mockResolvedValueOnce(
      Response.json(
        { sha },
        { headers: { date: "Sat, 19 Dec 2026 10:00:00 GMT" } },
      ),
    );
  await expect(readClockDate(fetcher)).resolves.toBe(date);
  await expect(readMain("fixture/arrow", fetcher)).resolves.toEqual({
    date: "Sat, 19 Dec 2026 10:00:00 GMT",
    sha,
  });
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
    "https://api.github.com/rate_limit",
    "https://api.github.com/repos/fixture/arrow/commits/master",
  ]);
  expect(
    fetcher.mock.calls.every(([, options]) => options?.cache === "no-store"),
  ).toBe(true);
});

it("rejects incomplete clock and main replies", async () => {
  const clockReplies = [
    Response.json({}, { status: 503, headers: { date } }),
    Response.json({}, { headers: { date: "bad" } }),
    Response.json({}),
  ];
  for (const reply of clockReplies) {
    await expect(readClockDate(async () => reply)).rejects.toThrow(
      "GitHub clock read failed",
    );
  }
  const mainReplies = [
    Response.json({ sha }),
    Response.json(null, { headers: { date } }),
    Response.json({ sha: "bad" }, { headers: { date } }),
  ];
  for (const reply of mainReplies) {
    await expect(readMain("fixture/arrow", async () => reply)).rejects.toThrow(
      /^GitHub/u,
    );
  }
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

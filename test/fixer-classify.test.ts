import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { classifyExit } from "../src/fixer/classify.js";
const nowMs = Date.parse("2026-12-20T00:00:00Z");
const base = { nowMs, stderr: "" };
const report = (
  exit_code: number,
  exit_classification: string,
  reason = "",
) => ({ exit_code, exit_classification, outcome: { reason } });
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/tirion/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
it.each([
  [0, fixture("success"), "success"],
  [1, report(1, "permission_fail"), "permission"],
  [1, fixture("incomplete"), "incomplete"],
  [1, report(1, "failure", "HTTP 429 retry after 17 minutes"), "quota"],
  [1, report(1, "failure", "weekly usage limit reached"), "quota"],
  [1, report(1, "failure", "refresh token revoked"), "auth"],
  [1, report(1, "failure", "unknown error"), "other"],
  [2, undefined, "bad-flags"],
  [3, undefined, "missing-session"],
  [75, report(75, "connection_lost"), "connection"],
  [130, report(130, "cancelled"), "other"],
  [
    143,
    { ...report(143, "cancelled"), outcome: { reason: "timed out" } },
    "timeout",
  ],
  [0, undefined, "success"],
  [0, {}, "other"],
  [1, report(1, "success"), "other"],
  [0, report(1, "incomplete"), "other"],
  [63, undefined, "other"],
] as const)(
  "classifies process exit %s (%j) as %s",
  (exitCode, result, kind) => {
    expect(classifyExit({ ...base, exitCode, result }).kind).toBe(kind);
  },
);
it("distinguishes operator shutdown, timeout, output cap and an explicit possible limit", () => {
  expect(
    classifyExit({ ...base, exitCode: null, stopped: "shutdown" }).kind,
  ).toBe("interrupted");
  expect(
    classifyExit({ ...base, exitCode: null, stopped: "deadline" }).kind,
  ).toBe("timeout");
  expect(
    classifyExit({ ...base, exitCode: 0, stopped: "output-cap" }).kind,
  ).toBe("other");
  const result = {
    ...report(1, "failure"),
    tools: { successes: 0 },
    usage: { turn: { provider_request_attempts: 1 } },
  };
  expect(classifyExit({ ...base, exitCode: 1, result })).toMatchObject({
    kind: "other",
    possibleQuota: true,
    requests: 1,
    hadToolSuccesses: false,
  });
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      result: { ...result, tools: { successes: 2 } },
    }),
  ).toMatchObject({ possibleQuota: false });
});
it("does not mistake a definite output cap or corrupt receipt for a usage-limit guess", () => {
  const usage = {
    tools: { successes: 0 },
    usage: { turn: { provider_request_attempts: 1 } },
  };
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      stopped: "output-cap",
      result: { ...report(1, "failure"), ...usage },
    }),
  ).toMatchObject({ kind: "other", possibleQuota: false });
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      result: { ...report(0, "success"), ...usage },
    }),
  ).toMatchObject({ kind: "other", possibleQuota: false });
});
it("rejects invalid reset dates and nonsensical usage, and keeps explicit tool success", () => {
  expect(
    classifyExit({ ...base, exitCode: 1, stderr: "429 retry after 0 minutes" })
      .resetMs,
  ).toBeNull();
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      stderr: "429 resets at 2026-02-31T12:30:00Z",
    }).resetMs,
  ).toBeNull();
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      stderr: "429 resets at 2026-12-20T24:00:00Z",
    }).resetMs,
  ).toBeNull();
  expect(
    classifyExit({
      ...base,
      exitCode: 1,
      result: {
        ...report(1, "failure"),
        usage: { turn: { provider_request_attempts: -1 } },
        tools: { successes: 1 },
        incomplete: { had_tool_successes: false },
      },
    }),
  ).toMatchObject({ requests: null, hadToolSuccesses: true });
  expect(
    classifyExit({ ...base, exitCode: 1, result: report(1, "cancelled") }),
  ).toMatchObject({ kind: "other" });
  expect(
    classifyExit({ ...base, exitCode: 130, result: report(130, "failure") }),
  ).toMatchObject({ kind: "other" });
});
it("classifies the real quota receipt and parses compound relative resets", () => {
  const result = fixture("quota");
  const stderr = readFileSync(
    new URL("./fixtures/tirion/quota.stderr.txt", import.meta.url),
    "utf8",
  );
  expect(classifyExit({ ...base, exitCode: 1, result, stderr })).toMatchObject({
    kind: "quota",
    pattern: "quota",
    resetMs: nowMs + 13 * 60_000,
    window: "5h",
  });
  const classify = (text: string) =>
    classifyExit({ ...base, exitCode: 1, stderr: text });
  expect(classify("quota; resets in 1h 5m")).toMatchObject({
    resetMs: nowMs + 65 * 60_000,
  });
  expect(classify("quota; resets in 2d 3h")).toMatchObject({
    resetMs: nowMs + 51 * 60 * 60_000,
    window: "week",
  });
  expect(classify("quota; resets in 5h 10m").window).toBe("5h");
  expect(classify("quota; resets in 5h 11m").window).toBe("week");
  expect(classify("quota; resets in 13m; resets in 13m").resetMs).toBe(
    nowMs + 13 * 60_000,
  );
  expect(classify("quota; resets in 13m; resets in 14m").resetMs).toBeNull();
});
it("only uses an unambiguous reset and exposes the matched pattern", () => {
  const classify = (stderr: string) =>
    classifyExit({ ...base, exitCode: 1, stderr });
  expect(classify("429 Retry after 17 minutes")).toMatchObject({
    kind: "quota",
    resetMs: nowMs + 17 * 60_000,
    pattern: "http-429",
  });
  expect(classify("Usage limit; reset at 11:25")).toMatchObject({
    kind: "quota",
    resetMs: null,
    pattern: "usage-limit",
  });
  expect(
    classify("weekly quota; resets at 2026-12-20T05:00:00+05:30"),
  ).toMatchObject({ kind: "quota", window: "week", resetMs: null });
  expect(
    classify("rate limit; resets at 2026-12-20T05:00:00+00:00"),
  ).toMatchObject({ resetMs: nowMs + 5 * 60 * 60_000 });
  expect(
    classify("429 retry after 1 minute; retry after 2 minutes"),
  ).toMatchObject({ resetMs: null });
});

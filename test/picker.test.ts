import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalizePages } from "../src/picker/canonicalize.js";
import { buildQueue } from "../src/picker/queue.js";
import { evaluateEligibility } from "../src/picker/eligibility.js";
import { policy } from "../src/config/policy.js";

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(join(process.cwd(), "test/fixtures/sonar", name), "utf8"),
  );

describe("picker against saved Sonar data", () => {
  it("canonicalizes the two real pages and produces the checked totals/order", () => {
    const pages = [
      fixture("issues-small-p1.json"),
      fixture("issues-small-p2.json"),
    ];
    const canonical = canonicalizePages(pages, "suryaprasanthcse_arrow");
    const result = buildQueue(canonical, {
      earlierVerdicts: [],
      projectKey: "suryaprasanthcse_arrow",
    });
    expect(canonical).toHaveLength(167);
    expect(result.queue).toHaveLength(54);
    expect(
      result.queue.filter((task) => task.rule === "python:S1192"),
    ).toHaveLength(45);
    expect(
      result.queue.filter((task) => task.rule !== "python:S1192"),
    ).toHaveLength(9);
    const perRule = Object.fromEntries(
      [...new Set(result.queue.map((task) => task.rule))].map((rule) => [
        rule,
        result.queue.filter((task) => task.rule === rule).length,
      ]),
    );
    expect(perRule).toEqual({
      "python:S1192": 45,
      "python:S117": 3,
      "python:S6397": 2,
      "python:S125": 1,
      "python:S1481": 1,
      "python:S1871": 1,
      "python:S7492": 1,
    });
    expect(result.queue[0]?.rule).toBe("python:S1192");
    expect(
      result.queue.slice(0, 18).map((task) => task.rule === "python:S1192"),
    ).toEqual(Array.from({ length: 18 }, (_, index) => index % 2 === 0));
  });

  it("assigns the configured first-failure code and treats unreadable effort as rejected", () => {
    const issue = canonicalizePages(
      [fixture("issues-small-p1.json")],
      "suryaprasanthcse_arrow",
    ).find((candidate) => candidate.rule === "python:S1192")!;
    const result = evaluateEligibility(
      { ...issue, effort_min: null },
      { earlierVerdicts: [], projectKey: "suryaprasanthcse_arrow" },
    );
    expect(result).toEqual({ eligible: false, reason: "P3_EFFORT_LIMIT" });
    expect(policy.allowlist).toBeDefined();
  });
});

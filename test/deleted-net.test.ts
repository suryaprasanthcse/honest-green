import { describe, expect, it } from "vitest";
import { expectedDeletedNet } from "../src/config/deleted-net.js";

describe("expected deletion limits", () => {
  it.each([
    ["python:S125", 165, 165, 1],
    ["python:S125", 165, 167, 3],
    ["python:S1481", undefined, undefined, 1],
    ["python:S1192", 165, 167, 0],
    ["python:S117", 165, 167, 0],
  ] as const)("matches the policy for %s", (rule, start, end, expected) => {
    expect(expectedDeletedNet(rule, start, end)).toBe(expected);
  });
});

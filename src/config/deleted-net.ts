import { policy } from "./policy.js";

export function expectedDeletedNet(
  rule: string,
  startLine: number | undefined,
  endLine: number | undefined,
): number {
  if (rule === "python:S1481") return policy.limits.s1481DeletedNet;
  if (rule === "python:S125")
    return startLine !== undefined && endLine !== undefined
      ? Math.max(1, endLine - startLine + 1)
      : 0;
  return policy.limits.defaultDeletedNet;
}

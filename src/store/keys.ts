import { canonicalJson, sha256, type JsonValue } from "./canonical-json.js";

export const steps = [
  "P1",
  "P2",
  "P3",
  "P4",
  "P5",
  "P6",
  "P7",
  "P8",
  "P9",
  "P10",
  "P11",
  "P12",
  "P13",
  "P14",
] as const;
export type StepId = (typeof steps)[number];
export const taskIdPattern = /^[a-f0-9]{12}$/u;
export const runIdPattern = /^\d{8}T\d{6}-[a-f0-9]{4}$/u;
export interface StepIdentity {
  runId: string;
  taskId: string | null;
  step: StepId;
  version: number;
  inputSha256: string;
  idemKey: string;
}

export function makeTaskId(projectKey: string, issueKey: string): string {
  return sha256(`${projectKey}\n${issueKey}`).slice(0, 12);
}

export function makeStepIdentity(
  input: Omit<StepIdentity, "inputSha256" | "idemKey"> & { reads: JsonValue },
): StepIdentity {
  const { runId, taskId, step, version, reads } = input;
  if (
    !runIdPattern.test(runId) ||
    (taskId !== null && !taskIdPattern.test(taskId)) ||
    !steps.includes(step) ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new TypeError("Invalid step identity");
  }
  const inputSha256 = sha256(canonicalJson(reads));
  const idemKey = sha256(
    [runId, taskId ?? "", step, version, inputSha256].join("\n"),
  );
  return { runId, taskId, step, version, inputSha256, idemKey };
}

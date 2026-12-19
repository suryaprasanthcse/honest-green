import { readFile } from "node:fs/promises";
import { atomicWrite, hasCode, type WriteHooks } from "./atomic-write.js";
import {
  canonicalJson,
  isObject,
  type JsonObject,
  type JsonValue,
} from "./canonical-json.js";
import type { EventLog } from "./events.js";
import type { StepId, StepIdentity } from "./keys.js";
import type { RunLock } from "./lock.js";
import type { Redactor } from "./redaction.js";
import { artifactPath } from "./run-paths.js";

export const stepSchema = "hg.step/1";
export interface StepEnvelope<T extends JsonValue> {
  schema: typeof stepSchema;
  step: StepId;
  step_version: number;
  task_id: string | null;
  idem_key: string;
  input_sha256: string;
  started_at: string;
  finished_at: string;
  status: "done";
  output: T;
}
export interface StepKey<T extends JsonValue> {
  identity: StepIdentity;
  file: string;
  decode(value: JsonValue): T;
}
export type RunStep = <T extends JsonValue>(
  key: StepKey<T>,
  fn: () => T | Promise<T>,
) => Promise<T>;
export interface StepContext {
  lock: RunLock;
  runId: string;
  log: EventLog;
  redactor: Redactor;
  now: () => Date;
  hooks?: WriteHooks;
}

export function matchesStepEnvelope(
  value: unknown,
  identity: StepIdentity,
): value is StepEnvelope<JsonValue> {
  return (
    isObject(value) &&
    value.schema === stepSchema &&
    value.status === "done" &&
    value.idem_key === identity.idemKey &&
    value.input_sha256 === identity.inputSha256 &&
    value.step === identity.step &&
    value.step_version === identity.version &&
    value.step_version === identity.version &&
    value.task_id === identity.taskId &&
    typeof value.started_at === "string" &&
    typeof value.finished_at === "string" &&
    "output" in value
  );
}

async function readSaved<T extends JsonValue>(
  path: string,
  key: StepKey<T>,
  redactor: Redactor,
): Promise<{ output: T } | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!matchesStepEnvelope(value, key.identity)) return null;
    canonicalJson(value.output);
    return { output: key.decode(redactor.json(value.output)) };
  } catch {
    return null;
  }
}

function evidence(step: StepId, output: JsonValue): JsonObject {
  if ((step === "P9" || step === "P10" || step === "P13") && isObject(output))
    return output as JsonObject;
  return {};
}

async function execute<T extends JsonValue>(
  context: StepContext,
  key: StepKey<T>,
  path: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  context.lock.assertHeld();
  const { identity } = key;
  const fields = {
    actor: "system" as const,
    step: identity.step,
    idem: identity.idemKey,
    ...(identity.taskId === null ? {} : { task_id: identity.taskId }),
  };
  const saved = await readSaved(path, key, context.redactor);
  if (saved !== null) {
    const { output } = saved;
    await context.log.append({
      ...fields,
      event: "step.reused",
      data: evidence(identity.step, output),
    });
    return output;
  }
  const started = context.now().toISOString();
  await context.log.append({ ...fields, event: "step.start" });
  const result = await fn();
  canonicalJson(result);
  const output = key.decode(context.redactor.json(result));
  const envelope: StepEnvelope<T> = {
    schema: stepSchema,
    step: identity.step,
    step_version: identity.version,
    task_id: identity.taskId,
    idem_key: identity.idemKey,
    input_sha256: identity.inputSha256,
    started_at: started,
    finished_at: context.now().toISOString(),
    status: "done",
    output,
  };
  await atomicWrite(
    path,
    Buffer.from(`${canonicalJson({ ...envelope })}\n`),
    context.hooks,
  );
  await context.log.append({
    ...fields,
    event: "step.done",
    data: evidence(identity.step, output),
  });
  return output;
}

export function createStepRunner(context: StepContext): RunStep {
  const inFlight = new Map<string, Promise<unknown>>();
  return async (key, fn) => {
    if (key.identity.runId !== context.runId)
      throw new Error("Step belongs to another run");
    const path = artifactPath(context.lock.runDir, key.file);
    const next = Promise.resolve(inFlight.get(path))
      .catch(() => undefined)
      .then(() => execute(context, key, path, fn));
    inFlight.set(path, next);
    try {
      return await next;
    } finally {
      if (inFlight.get(path) === next) inFlight.delete(path);
    }
  };
}

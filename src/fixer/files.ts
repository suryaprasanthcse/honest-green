import { open, readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { constants } from "node:fs";
import { hasCode } from "../store/atomic-write.js";
import { isObject, type JsonValue } from "../store/canonical-json.js";
import { makeStepIdentity, type StepId } from "../store/keys.js";
import { artifactPath } from "../store/run-paths.js";
import type { RunStore } from "../store/run-store.js";

export async function loadBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}
export async function loadJson(path: string): Promise<unknown> {
  const bytes = await loadBytes(path);
  return bytes === null ? null : JSON.parse(bytes.toString());
}
export async function loadBounded(
  path: string,
  max: number,
): Promise<Buffer | null> {
  const parent = await realpath(dirname(path)).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  });
  if (parent === null) return null;
  if (parent !== dirname(path))
    throw new Error("Unsafe Tirion result directory");
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  });
  if (!fd) return null;
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > max)
      throw new Error("Invalid Tirion result artifact");
    const bytes = Buffer.alloc(max + 1);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead > max) throw new Error("Tirion result artifact is too large");
    return bytes.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}

export interface RunFiles {
  dir: string;
  prefix: string;
  runId: string;
  taskId: string;
  store: RunStore;
}
export function step<T extends JsonValue>(
  files: RunFiles,
  id: StepId,
  name: string,
  reads: JsonValue,
  decode: (v: JsonValue) => T,
  fn: () => Promise<T>,
): Promise<T> {
  return files.store.runStep(
    {
      file: `${files.prefix}/${name}`,
      identity: makeStepIdentity({
        runId: files.runId,
        taskId: files.taskId,
        step: id,
        version: 1,
        reads,
      }),
      decode,
    },
    fn,
  );
}
export function taskPath(files: RunFiles, name: string): string {
  return artifactPath(files.dir, `${files.prefix}/${name}`);
}
export function objectValue(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error("Expected a JSON object");
  return value;
}
export async function rawEvidence(
  files: RunFiles,
  name: string,
  bytes: Buffer,
): Promise<void> {
  const path = `${files.prefix}/${name}`;
  try {
    await files.store.writeRawArtifact(path, bytes);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("Raw artifact contains a known secret")
    )
      throw error;
    await files.store.append({
      actor: "fixer",
      task_id: files.taskId,
      event: "error",
      data: { artifact: name, reason: "raw_evidence_contains_known_secret" },
    });
  }
}

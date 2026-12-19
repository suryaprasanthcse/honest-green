import { loadBounded, step, taskPath, type RunFiles } from "../fixer/files.js";
import { canonicalJson, type JsonValue } from "../store/canonical-json.js";
import { readEvents } from "../store/events.js";
import { makeStepIdentity, type StepId } from "../store/keys.js";
import {
  loadEvidence,
  readEnvelope,
  type GatePolicy,
} from "../gatekeeper/evidence.js";
import { decode, type Check } from "../gatekeeper/schema.js";

export function readArtifact(files: RunFiles, name: string) {
  return loadBounded(taskPath(files, name), 8_000_000);
}
export function writeArtifact(files: RunFiles, name: string, value: JsonValue) {
  return files.store.writeArtifact(`${files.prefix}/${name}`, value);
}
export async function readIntent<T>(
  files: RunFiles,
  name: string,
  check: Check<T>,
) {
  const bytes = await readArtifact(files, name);
  if (bytes === null) return null;
  const parsed: JsonValue = JSON.parse(bytes.toString());
  if (!bytes.equals(Buffer.from(`${canonicalJson(parsed)}\n`)))
    throw new Error("Invalid WP6 intent encoding");
  return decode(check, parsed);
}
export function taskEvidence(files: RunFiles, remote = true) {
  return loadEvidence((name) => readArtifact(files, name), remote);
}
export async function eventHistory(files: Pick<RunFiles, "dir">) {
  const snapshot = await readEvents(`${files.dir}/events.jsonl`);
  if (snapshot.problem || snapshot.tail.length)
    throw new Error("Invalid WP6 event history");
  return snapshot.events;
}

export async function guardedStep<T extends JsonValue>(
  files: RunFiles,
  ctx: GatePolicy,
  id: StepId,
  name: string,
  reads: JsonValue,
  check: Check<T>,
  action: () => Promise<T>,
) {
  const raw = await readArtifact(files, name);
  const key = makeStepIdentity({
    runId: ctx.runId,
    taskId: ctx.taskId,
    step: id,
    version: 1,
    reads,
  });
  if (raw) {
    const saved = readEnvelope(raw, ctx, id, check);
    if (key.idemKey !== saved.idem_key)
      throw new Error("Saved WP6 step inputs changed");
  } else {
    const history = await eventHistory(files);
    if (
      history.some(
        (event) =>
          event.task_id === ctx.taskId &&
          event.step === id &&
          (event.event === "step.done" || event.event === "step.reused"),
      )
    )
      throw new Error("Completed WP6 step is missing");
  }
  return step(files, id, name, reads, (value) => decode(check, value), action);
}

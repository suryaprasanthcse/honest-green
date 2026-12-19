import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { policy, policySha256 } from "../config/policy.js";
import { hasCode } from "../store/atomic-write.js";
import {
  canonicalJson,
  isDigest,
  isObject,
  sha256,
  type JsonValue,
} from "../store/canonical-json.js";
import {
  makeStepIdentity,
  taskIdPattern,
  type StepIdentity,
} from "../store/keys.js";
import { stepSchema } from "../store/run-step.js";
import type { RunStore } from "../store/run-store.js";
import type { IntakeSource } from "./intake-source.js";
import type {
  CanonicalIssue,
  EarlierVerdict,
  QueueTask,
  RejectedIssue,
} from "./types.js";

export const p3File = "01-intake/p3.step.json";
const queueFile = "03-queue.json";
const rejectedFile = "03-rejected.jsonl";
export type Deal = { queue: QueueTask[]; rejected: RejectedIssue[] };
const identityDecode = (value: JsonValue) => value;

async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

function p3Identity(
  envelope: Record<string, unknown>,
  runId: string,
): StepIdentity {
  const {
    input_sha256: inputSha256,
    idem_key: idemKey,
    step_version: version,
  } = envelope;
  if (
    version !== 1 ||
    !isDigest(inputSha256) ||
    idemKey !== sha256([runId, "", "P3", version, inputSha256].join("\n"))
  )
    throw new Error(
      "Saved P3 does not belong to this run or has an invalid identity",
    );
  return { runId, taskId: null, step: "P3", version, inputSha256, idemKey };
}
function isQueueTask(value: unknown): value is QueueTask {
  return (
    isObject(value) &&
    typeof value.task_id === "string" &&
    taskIdPattern.test(value.task_id) &&
    typeof value.issue_key === "string" &&
    typeof value.file === "string" &&
    typeof value.rule === "string" &&
    Object.hasOwn(policy.allowlist, value.rule) &&
    Number.isSafeInteger(value.effort_min) &&
    (value.line === null || Number.isSafeInteger(value.line))
  );
}
function queueOutput(output: unknown): {
  queue: QueueTask[];
  rejected: unknown[];
} {
  if (
    !isObject(output) ||
    !Array.isArray(output.queue) ||
    !output.queue.every(isQueueTask) ||
    !Array.isArray(output.rejected)
  )
    throw new Error("Invalid saved P3 output");
  return { queue: output.queue, rejected: output.rejected };
}
export async function finishedP3(runDir: string, runId: string) {
  const text = await readIfPresent(join(runDir, p3File));
  if (text === null) return null;
  const envelope: unknown = JSON.parse(text.toString("utf8"));
  if (
    !isObject(envelope) ||
    envelope.schema !== stepSchema ||
    envelope.status !== "done" ||
    envelope.step !== "P3" ||
    envelope.task_id !== null ||
    typeof envelope.started_at !== "string" ||
    typeof envelope.finished_at !== "string"
  )
    throw new Error("Invalid saved P3 envelope");
  const identity = p3Identity(envelope, runId);
  return { identity, output: queueOutput(envelope.output) };
}

export async function writeIntakeSteps(
  store: RunStore,
  runId: string,
  source: IntakeSource,
  issues: CanonicalIssue[],
) {
  const { total, pageHashes, analysisSha, profile } = source;
  const version = 1;
  const taskId = null;
  const p1 = makeStepIdentity({
    runId,
    taskId,
    step: "P1",
    version,
    reads: {
      total,
      page_hashes: pageHashes,
      analysisSha,
      policy_sha256: policySha256,
    },
  });
  await store.runStep(
    { identity: p1, file: "01-intake/meta.json", decode: identityDecode },
    () => ({
      total,
      page_count: pageHashes.length,
      page_sha256: pageHashes,
      analysis_sha: analysisSha,
      profile,
      policy_sha256: policySha256,
    }),
  );
  const p2 = makeStepIdentity({
    runId,
    taskId,
    step: "P2",
    version,
    reads: issues,
  });
  await store.runStep(
    { identity: p2, file: "01-intake/p2.step.json", decode: identityDecode },
    () => issues,
  );
  await store.writeRawArtifact(
    "02-canonical.jsonl",
    Buffer.from(issues.map((issue) => JSON.stringify(issue)).join("\n") + "\n"),
  );
}
export async function commitDeal(
  store: RunStore,
  runId: string,
  issues: CanonicalIssue[],
  earlier: EarlierVerdict[],
  deal: Deal,
) {
  const identity = makeStepIdentity({
    runId,
    taskId: null,
    step: "P3",
    version: 1,
    reads: { issues, earlier, policy_sha256: policySha256 },
  });
  const value = await store.runStep(
    { identity, file: p3File, decode: identityDecode },
    () => deal,
  );
  return queueOutput(value);
}
export async function reuseDeal(
  store: RunStore,
  saved: NonNullable<Awaited<ReturnType<typeof finishedP3>>>,
) {
  await store.runStep(
    { identity: saved.identity, file: p3File, decode: identityDecode },
    () => {
      throw new Error("Finished P3 cannot be reused");
    },
  );
  return saved.output;
}
function readRejections(
  rejected: unknown[],
  issues: CanonicalIssue[],
): RejectedIssue[] {
  const byKey = new Map(issues.map((issue) => [issue.issue_key, issue]));
  return rejected.map((record) => {
    if (
      !isObject(record) ||
      typeof record.issue_key !== "string" ||
      typeof record.reason !== "string"
    )
      throw new Error("Invalid saved P3 rejection");
    // Include metadata even when resuming a P3 written before it was added.
    const issue = byKey.get(record.issue_key);
    if (!issue) throw new Error("Saved P3 rejection has no canonical issue");
    const { issue_key, rule, file, line } = issue;
    return {
      issue_key,
      rule,
      file,
      line,
      reason: record.reason as RejectedIssue["reason"],
    };
  });
}
export async function publishDeal(
  store: RunStore,
  runDir: string,
  output: ReturnType<typeof queueOutput>,
  issues: CanonicalIssue[],
  announced: boolean,
): Promise<Deal> {
  const { queue } = output;
  const rejected = readRejections(output.rejected, issues);
  const savedQueue = await readIfPresent(join(runDir, queueFile));
  if (savedQueue === null) await store.writeArtifact(queueFile, queue);
  else if (!savedQueue.equals(Buffer.from(`${canonicalJson(queue)}\n`)))
    throw new Error(
      "Saved queue disagrees with finished P3; refusing to overwrite it",
    );
  if ((await readIfPresent(join(runDir, rejectedFile))) === null) {
    const jsonl = rejected.map((item) => `${canonicalJson(item)}\n`).join("");
    await store.writeRawArtifact(rejectedFile, Buffer.from(jsonl));
  }
  if (!announced) {
    const task_ids = queue.map((task) => task.task_id);
    const merge_count = queue.filter(
      (task) => task.rule === "python:S1192",
    ).length;
    await store.append({
      event: "queue.ready",
      actor: "picker",
      data: {
        task_ids,
        first_five: task_ids.slice(0, 5),
        merge_count,
        report_count: queue.length - merge_count,
      },
    });
  }
  return { queue, rejected };
}

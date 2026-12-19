import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
} from "@future-agi/omega-core";
import type { RunFiles } from "../fixer/files.js";
import {
  isDigest,
  isObject,
  sha256,
  type JsonValue,
} from "../store/canonical-json.js";
import { isCommitSha } from "../store/evidence-types.js";
import { makeStepIdentity } from "../store/keys.js";
import type { P12Data } from "../store/event-types.js";
import {
  evidenceNames,
  readEnvelope,
  type GatePolicy,
  type GateResult,
} from "../gatekeeper/evidence.js";
import {
  admittedAction,
  authorized,
  mergeMounts,
  mergeToolName,
} from "../gatekeeper/guard.js";
import {
  either,
  list,
  one,
  positive,
  record,
  text,
  timestamp,
  prSchema,
  type Check,
  type Patch,
  type Pr,
} from "../gatekeeper/schema.js";
import { reasonCodes } from "../gatekeeper/reasons.js";
import {
  eventHistory,
  guardedStep,
  readArtifact,
  readIntent,
  taskEvidence,
  writeArtifact,
} from "./artifacts.js";
import type { Github, PullRequest } from "./github.js";
import { validateLivePr } from "./pull-request.js";

const hashMap: Check<GateResult["hashes"]> = (v): v is GateResult["hashes"] =>
  isObject(v) &&
  Object.entries(v).every(
    ([key, value]) =>
      evidenceNames.some((name) => name === key) && isDigest(value),
  );
export const gateSchema = record({
  decision: one("allow", "refuse", "would_merge"),
  reasons: list(one(...reasonCodes)),
  hashes: hashMap,
  policy_sha256: isDigest,
});
const intentName = "12-merge.intent.json";

export function hasCoAuthoredBy(message: string) {
  return message
    .split("\n")
    .some((line) => /^co-authored-by\s*:/i.test(line.trim()));
}
const intentSchema = record({
  idem: isDigest,
  pr_number: positive,
  base_sha: isCommitSha,
  head_sha: isCommitSha,
  subject: text,
  fork: text,
  gate_sha256: isDigest,
});
const loadIntent = (files: RunFiles) =>
  readIntent(files, intentName, intentSchema);
type Intent = NonNullable<Awaited<ReturnType<typeof loadIntent>>>;
const mergeSuccess = record({
  merged: one(true),
  pr_number: positive,
  merge_sha: isCommitSha,
  merged_at: timestamp,
  merge_idem: isDigest,
  recovered: one(true, false),
});
const mergeFailure = record({
  merged: one(false),
  reasons: list(one(...reasonCodes)),
});
const mergeSchema = either(mergeSuccess, mergeFailure);
export type MergeOutcome =
  typeof mergeSchema extends Check<infer T> ? T : never;

function refuse(...reasons: Array<(typeof reasonCodes)[number]>): MergeOutcome {
  return { merged: false, reasons };
}

type MergeInput = {
  files: RunFiles;
  ctx: GatePolicy;
  pr: Pr;
  patch: Patch;
  gh: Github;
  gate: GateResult;
  gateHash: string;
  stopBeforeMutation?: AbortSignal | undefined;
};
function intentFor(input: MergeInput) {
  const { ctx, pr, patch, gateHash } = input;
  const key = makeStepIdentity({
    runId: ctx.runId,
    taskId: ctx.taskId,
    step: "P12",
    version: 1,
    reads: { gate_sha256: gateHash },
  });
  return {
    idem: key.idemKey,
    pr_number: pr.pr_number,
    base_sha: patch.base_sha,
    head_sha: patch.head_sha,
    subject: `Honest Green [hg:${ctx.taskId}]`,
    fork: ctx.fork,
    gate_sha256: gateHash,
  };
}

async function fresh(input: MergeInput) {
  const { files, ctx, gate, gateHash } = input;
  const raw = await readArtifact(files, "11-gate.json");
  if (!raw || sha256(raw) !== gateHash || ctx.mode !== "merge") return false;
  const saved = readEnvelope(raw, ctx, "P11", gateSchema).output;
  if (
    (await eventHistory(files)).some(
      (event) => event.event === "merging.stopped",
    )
  )
    return false;
  const evidence = await taskEvidence(files);
  return authorized(evidence, ctx, saved) && authorized(evidence, ctx, gate);
}

async function validateCommit(
  files: RunFiles,
  gh: Github,
  intent: Intent,
  sha: string,
) {
  const commit = await gh.commit(sha);
  const expected = `${intent.subject}\n\nHonest-Green-Key: ${intent.idem}`;
  if (
    commit.message.trimEnd() !== expected ||
    commit.parents.length !== 1 ||
    commit.parents[0] !== intent.base_sha ||
    hasCoAuthoredBy(commit.message)
  ) {
    await files.store.append({
      event: "error",
      actor: "merge",
      task_id: files.taskId,
      step: "P12",
      data: { reason: "unexpected_squash_commit", merge_sha: sha },
    });
    await files.store.append({
      event: "merging.stopped",
      actor: "merge",
      task_id: files.taskId,
      step: "P12",
      data: { reason: "unexpected_squash_commit" },
    });
    throw new Error("GitHub squash commit did not match its intent");
  }
}

async function materialize(
  files: RunFiles,
  gh: Github,
  intent: Intent,
  pr: PullRequest,
  recovered: boolean,
): Promise<MergeOutcome> {
  if (pr.state !== "MERGED" || !pr.mergeSha || !pr.mergedAt)
    throw new Error("GitHub merge not confirmed");
  await validateCommit(files, gh, intent, pr.mergeSha);
  const data: P12Data = {
    pr_number: intent.pr_number,
    merge_sha: pr.mergeSha,
    merged_at: pr.mergedAt,
  };
  const prior = (await eventHistory(files)).find(
    (e) =>
      (e.event === "merge.done" || e.event === "merge.recovered") &&
      e.task_id === files.taskId,
  );
  if (
    prior &&
    (prior.idem !== intent.idem ||
      prior.data.merge_sha !== pr.mergeSha ||
      prior.data.merged_at !== pr.mergedAt ||
      prior.data.pr_number !== pr.number)
  )
    throw new Error("Conflicting merge event");
  if (!prior)
    await files.store.append({
      event: recovered ? "merge.recovered" : "merge.done",
      actor: "merge",
      task_id: files.taskId,
      step: "P12",
      idem: intent.idem,
      data,
    });
  return {
    ...data,
    merged: true,
    merge_idem: intent.idem,
    recovered: prior ? prior.event === "merge.recovered" : recovered,
  };
}

async function live(input: MergeInput) {
  const found = await input.gh.view(input.pr.pr_number);
  if (!found) throw new Error("Missing live pull request");
  await validateLivePr(input.files, found, input.pr);
  return found;
}

async function executeMerge(
  input: MergeInput,
  intent: Intent,
): Promise<MergeOutcome> {
  const { files, gh } = input;
  if (!gh.merge || !(await fresh(input))) return refuse("R15_EVIDENCE_STALE");
  const current = await gh.view(input.pr.pr_number);
  if (!current) throw new Error("Missing live pull request");
  if (current.state !== "OPEN" || current.head !== intent.head_sha)
    return refuse("R15_EVIDENCE_STALE");
  await validateLivePr(files, current, input.pr);
  if ((await gh.main()) !== intent.base_sha) return refuse("E07_BASE_MOVED");
  await writeArtifact(files, intentName, intent);
  const result = await admittedAction(
    () => fresh(input),
    () => {
      input.stopBeforeMutation?.throwIfAborted();
      return gh.merge!(
        intent.pr_number,
        intent.head_sha,
        intent.subject,
        intent.idem,
      );
    },
  );
  if (result.refused) return refuse("R15_EVIDENCE_STALE");
  return materialize(files, gh, intent, await live(input), false);
}

async function mountMerge(
  input: MergeInput,
  intent: Intent,
): Promise<MergeOutcome> {
  const { stepHooks, middleware } = mergeMounts(() => fresh(input));
  const tools = new ToolRegistry({ validateInput: true });
  let outcome: MergeOutcome | undefined;
  let failed = false;
  tools.register({
    name: mergeToolName,
    description: "Squash the pinned task on its run fork",
    inputSchema: { type: "object", additionalProperties: false },
    mutating: true,
    annotations: { destructive: true },
    async execute() {
      try {
        outcome = await executeMerge(input, intent);
      } catch (error) {
        failed = true;
        throw error;
      }
      return outcome;
    },
  });
  const runtime = new OmegaRuntime({ tools, middleware: [middleware] });
  const runner = new AgentWorkflowRunner({
    runtime,
    stepHooks,
    journal: false,
  });
  await runner.run(
    {
      id: "honest-green-merge",
      name: "Honest Green merge",
      nodes: [
        {
          id: "merge",
          kind: "tool",
          config: { tool: mergeToolName, arguments: {} },
        },
      ],
      edges: [],
    },
    { input: {} },
  );
  if (failed)
    throw new Error("Merge outcome unresolved; resume to reconcile GitHub");
  return outcome ?? refuse("R15_EVIDENCE_STALE");
}

export async function mergeTask(input: MergeInput) {
  const { files, ctx, gate, gateHash } = input;
  const intent = intentFor(input);
  return guardedStep(
    files,
    ctx,
    "P12",
    "12-merge.json",
    { gate_sha256: gateHash },
    mergeSchema,
    async () => {
      const saved = await loadIntent(files);
      if (saved) {
        // First external action on recovery, even if the gate is no longer fresh.
        const found = await live(input);
        if (
          Object.keys(intent).some(
            (key) => intent[key as keyof Intent] !== saved[key as keyof Intent],
          )
        )
          throw new Error("Conflicting merge intent");
        if (found.state === "MERGED")
          return materialize(files, input.gh, saved, found, true);
        if (found.state !== "OPEN") return refuse("R15_EVIDENCE_STALE");
      }
      if (ctx.mode !== "merge" || gate.decision !== "allow" || !input.gh.merge)
        return refuse();
      return mountMerge(input, intent);
    },
  );
}

export async function reconcileMerge(
  files: RunFiles,
  ctx: GatePolicy,
  gh: Github,
) {
  const intent = await loadIntent(files);
  if (!intent || (await readArtifact(files, "12-merge.json"))) return;
  const reads = { gate_sha256: intent.gate_sha256 };
  const expected = makeStepIdentity({
    runId: ctx.runId,
    taskId: ctx.taskId,
    step: "P12",
    version: 1,
    reads,
  });
  if (intent.fork !== ctx.fork || intent.idem !== expected.idemKey)
    throw new Error("Unbound merge recovery intent");
  // Reconcile the already possible side effect before a damaged local input can short-circuit recovery.
  const found = await gh.view(intent.pr_number);
  if (!found || found.head !== intent.head_sha)
    throw new Error("Unresolved GitHub merge intent");
  if (found.state !== "MERGED") return;
  const pr = readEnvelope(
    (await readArtifact(files, "09-pr.json")) ?? undefined,
    ctx,
    "P9",
    prSchema,
  ).output;
  await validateLivePr(files, found, pr);
  await guardedStep(
    files,
    ctx,
    "P12",
    "12-merge.json",
    reads,
    mergeSchema,
    () => materialize(files, gh, intent, found, true),
  );
}

export async function noMerge(
  files: RunFiles,
  ctx: GatePolicy,
  gateHash: string,
) {
  if (await loadIntent(files))
    throw new Error("Unresolved prior merge intent; refusing to discard it");
  return guardedStep(
    files,
    ctx,
    "P12",
    "12-merge.json",
    { gate_sha256: gateHash } satisfies JsonValue,
    mergeSchema,
    async () => refuse(),
  );
}

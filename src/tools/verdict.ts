import type { RunFiles } from "../fixer/files.js";
import { isCommitSha } from "../store/evidence-types.js";
import { canonicalJson, isDigest } from "../store/canonical-json.js";
import type { TaskVerdictData } from "../store/event-types.js";
import type { GatePolicy, readLocal } from "../gatekeeper/evidence.js";
import {
  count,
  decode,
  either,
  list,
  one,
  record,
  text,
  type Check,
  type Pr,
} from "../gatekeeper/schema.js";
import { reasonCodes, type Reason } from "../gatekeeper/reasons.js";
import {
  eventHistory,
  guardedStep,
  readIntent,
  writeArtifact,
} from "./artifacts.js";
import type { Confirmation } from "./confirm.js";
import type { Github } from "./github.js";
import { validateLivePr } from "./pull-request.js";
import type { MergeOutcome } from "./merge.js";

const intent = record({ number: count, marker: text, body: text });
const intentName = "14-verdict.intent.json";
const common = {
  reasons: list(one(...reasonCodes)),
  pr_url: either(text, one(null)),
  attempts: either(count, one(null)),
  model_requests: either(count, one(null)),
  timings_ms: record({
    P4: either(count, one(null)),
    P6: either(count, one(null)),
    P7: either(count, one(null)),
    P8: either(count, one(null)),
    P9: either(count, one(null)),
    P10: either(count, one(null)),
    P11: either(count, one(null)),
    P12: either(count, one(null)),
    P13: either(count, one(null)),
  }),
};
export const verdictSchema = either(
  record({
    ...common,
    verdict: one("MERGED"),
    merge_sha: isCommitSha,
    merge_idem: isDigest,
    merge_url: text,
    confirm: one("confirmed", "unconfirmed"),
    confirmation_reason: text,
  }),
  record({
    ...common,
    verdict: one("REFUSED", "WOULD_MERGE"),
    confirm: one(null),
  }),
);
type Verdict = typeof verdictSchema extends Check<infer T> ? T : never;
const durations = [
  "P4",
  "P6",
  "P7",
  "P8",
  "P9",
  "P10",
  "P11",
  "P12",
  "P13",
] as const;

async function closeRefused(
  files: RunFiles,
  ctx: GatePolicy,
  gh: Github,
  pr: Pr,
  reasons: Reason[],
) {
  const marker = `<!-- honest-green:${ctx.runId}:${ctx.taskId}:refused -->`;
  const expected = {
    number: pr.pr_number,
    marker,
    body: `Honest Green refused this patch: ${reasons.join(", ")}.\n\n${marker}`,
  };
  const saved = await readIntent(files, intentName, intent);
  if (saved && canonicalJson(saved) !== canonicalJson(expected))
    throw new Error("Conflicting PR closure intent");
  if (!saved) await writeArtifact(files, intentName, expected);
  const found = await gh.view(pr.pr_number);
  if (!found) throw new Error("Missing PR for refusal");
  await validateLivePr(files, found, pr);
  if (found.state === "MERGED")
    throw new Error("Refused PR unexpectedly merged");
  async function markerCount() {
    const matches = (await gh.comments(pr.pr_number)).filter((comment) =>
      comment.includes(marker),
    );
    if (
      matches.length > 1 ||
      (matches.length === 1 && matches[0] !== expected.body)
    )
      throw new Error("Conflicting refusal comments");
    return matches.length;
  }
  const count = await markerCount();
  if (found.state === "CLOSED") {
    if (count !== 1)
      throw new Error("PR closed before refusal comment was verified");
    return;
  }
  if (count === 0) {
    await writeArtifact(files, intentName, expected);
    await gh.comment(pr.pr_number, expected.body);
    if ((await markerCount()) !== 1)
      throw new Error("Refusal comment not visible");
  }
  await writeArtifact(files, intentName, expected);
  await gh.close(pr.pr_number);
  const closed = await gh.view(pr.pr_number);
  if (closed?.state !== "CLOSED") throw new Error("Refused PR is not closed");
  await validateLivePr(files, closed, pr);
}

async function statistics(
  files: RunFiles,
  local: ReturnType<typeof readLocal> | null,
) {
  const all = await eventHistory(files);
  const task = all.filter((event) => event.task_id === files.taskId);
  const timings = durations.map((step) => {
    const done = task.find(
      (event) => event.step === step && event.event === "step.done",
    );
    const start = task.find(
      (event) =>
        event.step === step &&
        event.event === "step.start" &&
        event.idem === done?.idem,
    );
    return [
      step,
      done && start
        ? Math.max(0, Date.parse(done.ts) - Date.parse(start.ts))
        : null,
    ] as const;
  });
  const exits = task.filter(
    (event) => event.step === "P6" && event.event === "fixer.exit",
  );
  const canTotal =
    exits.length > 0 && exits.every((event) => count(event.data.requests));
  const total = canTotal
    ? exits.reduce((sum, event) => sum + Number(event.data.requests), 0)
    : null;
  return {
    attempts: local?.fix.attempt ?? null,
    model_requests: total,
    timings_ms: Object.fromEntries(timings),
  };
}

type VerdictInput = {
  files: RunFiles;
  ctx: GatePolicy;
  gh?: Github;
  pr: Pr | null;
  reasons: Reason[];
  confirmation: Confirmation | null;
  merge: MergeOutcome;
  gateHash: string;
  local: ReturnType<typeof readLocal> | null;
  cleanup?: () => Promise<void>;
};
export async function writeVerdict(input: VerdictInput) {
  const { files, ctx, gh, pr, reasons, confirmation, merge, gateHash, local } =
    input;
  return guardedStep(
    files,
    ctx,
    "P14",
    "14-verdict.json",
    { gate_sha256: gateHash, merge, confirmation, reasons },
    verdictSchema,
    async () => {
      const facts = await statistics(files, local);
      const common = { ...facts, reasons, pr_url: pr?.url ?? null };
      if (merge.merged) {
        if (!confirmation)
          throw new Error("Missing merge confirmation outcome");
        await input.cleanup?.();
        return decode(verdictSchema, {
          ...common,
          verdict: "MERGED",
          merge_sha: merge.merge_sha,
          merge_idem: merge.merge_idem,
          merge_url: `https://github.com/${ctx.fork}/commit/${merge.merge_sha}`,
          confirm: confirmation.confirm,
          confirmation_reason: confirmation.reason,
        });
      }
      const verdict = reasons.length ? "REFUSED" : "WOULD_MERGE";
      if (verdict === "REFUSED" && pr) {
        if (!gh) throw new Error("Missing GitHub client for PR closure");
        await closeRefused(files, ctx, gh, pr, reasons);
      }
      await input.cleanup?.();
      return decode(verdictSchema, { ...common, verdict, confirm: null });
    },
  );
}

export async function publishVerdict(files: RunFiles, verdict: Verdict) {
  const data: TaskVerdictData =
    verdict.verdict === "MERGED"
      ? {
          verdict: "MERGED",
          merge_sha: verdict.merge_sha,
          merge_idem: verdict.merge_idem,
        }
      : { verdict: verdict.verdict };
  const matches = (await eventHistory(files)).filter(
    (e) => e.event === "task.verdict" && e.task_id === files.taskId,
  );
  if (matches.length > 1) throw new Error("Duplicate task verdict events");
  const [prior] = matches;
  if (prior) {
    if (
      prior.data.verdict !== data.verdict ||
      (data.verdict === "MERGED" &&
        (prior.data.merge_sha !== data.merge_sha ||
          prior.data.merge_idem !== data.merge_idem))
    )
      throw new Error("Conflicting task verdict");
    return;
  }
  await files.store.append({
    event: "task.verdict",
    actor: "clerk",
    step: "P14",
    task_id: files.taskId,
    data: { ...data, reasons: verdict.reasons },
  });
}

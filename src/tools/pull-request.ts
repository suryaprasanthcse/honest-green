import type { RunFiles } from "../fixer/files.js";
import { isCommitSha } from "../store/evidence-types.js";
import type { LogAnchor } from "../store/event-types.js";
import type {
  GatePolicy,
  readLocalForDiagnostics,
} from "../gatekeeper/evidence.js";
import { anchorSchema, record, text, type Pr } from "../gatekeeper/schema.js";
import { canonicalJson } from "../store/canonical-json.js";
import { eventHistory, readIntent, writeArtifact } from "./artifacts.js";
import type { Github, PullRequest } from "./github.js";

export class BaseMoved extends Error {
  readonly retryBeforePr: boolean;
  constructor(retryBeforePr = false) {
    super("E07_BASE_MOVED");
    this.retryBeforePr = retryBeforePr;
  }
}
const intentName = "09-pr.intent.json";
const intentSchema = record({
  branch: text,
  head_sha: isCommitSha,
  base_sha: isCommitSha,
  title: text,
  body: text,
  anchor: anchorSchema,
});
type Local = ReturnType<typeof readLocalForDiagnostics>;
type Intent = NonNullable<Awaited<ReturnType<typeof loadIntent>>>;
const loadIntent = (files: RunFiles) =>
  readIntent(files, intentName, intentSchema);

function bodyFor(local: Local, runId: string, anchor: LogAnchor) {
  const { witness, ir, patch } = local;
  const file = ir.target.file.replace(/[^a-z0-9_/-]/giu, " ");
  const rule =
    ir.rule.merge === "yes"
      ? "python:S1192 (repeated string literal)"
      : ir.rule.key.replace(/[^a-z0-9:]/giu, " ");
  const change =
    ir.rule.merge === "yes"
      ? "Captured a constant extraction"
      : "Captured a report-only candidate";
  const reasons = witness.reasons.length
    ? witness.reasons.join(", ")
    : "zero refusal reasons";
  return `${change} in \`${file}\` (+${patch.lines_added}, -${patch.lines_deleted} lines).\n\nRule: ${rule}.\n\nWitness: ${reasons}; shape ${witness.shape.result}, completeness ${witness.completeness.result}. Python 3.8: ${witness.pythons["3.8"].head.passed} passed; Python 3.13: ${witness.pythons["3.13"].head.passed} passed.\n\nLog: ${runId} seq ${anchor.seq} ${anchor.hash}`;
}

function makeIntent(local: Local, ctx: GatePolicy, anchor: LogAnchor) {
  const { base_sha, head_sha } = local.patch;
  return {
    base_sha,
    head_sha,
    branch: `hg/${ctx.runId.slice(-4)}/${ctx.taskId}`,
    title: `Honest Green ${local.ir.rule.key.replace(/[^a-z0-9:]/giu, " ")} [hg:${ctx.taskId}]`,
    body: bodyFor(local, ctx.runId, anchor),
    anchor,
  };
}

async function intentFor(files: RunFiles, local: Local, ctx: GatePolicy) {
  const saved = await loadIntent(files);
  const events = await eventHistory(files);
  const target = saved
    ? events.find(
        (e) => e.seq === saved.anchor.seq && e.hash === saved.anchor.hash,
      )
    : events.at(-1);
  if (!target || target.run_id !== ctx.runId)
    throw new Error("Missing matching PR log anchor");
  const intent = makeIntent(local, ctx, { seq: target.seq, hash: target.hash });
  if (saved && canonicalJson(saved) !== canonicalJson(intent))
    throw new Error("Stale PR intent");
  if (!saved) await writeArtifact(files, intentName, intent);
  return intent;
}

function prOutput(found: PullRequest, intent: Intent): Pr {
  if (
    found.branch !== intent.branch ||
    found.head !== intent.head_sha ||
    found.title !== intent.title ||
    found.body !== intent.body
  )
    throw new Error("GitHub PR differs from durable intent");
  return {
    pr_number: found.number,
    head_sha: found.head,
    created_at: found.createdAt,
    anchor: intent.anchor,
    url: found.url,
  };
}

export async function openPullRequest(
  files: RunFiles,
  ctx: GatePolicy,
  local: Local,
  gh: Github,
  repository: string,
  stopBeforeMutation?: AbortSignal,
  skipBaseCheck = false,
): Promise<Pr> {
  const retryBeforePr = !(await loadIntent(files));
  const intent = await intentFor(files, local, ctx);
  const checkBase = async (retry = false) => {
    if (!skipBaseCheck && (await gh.main()) !== intent.base_sha)
      throw new BaseMoved(retry);
  };
  const found = await gh.find(intent.branch);
  if (found) {
    if (found.state !== "OPEN")
      throw new Error("Recovered pull request is not open");
    await checkBase();
    return prOutput(found, intent);
  }
  await checkBase(retryBeforePr);
  // An existing write intent is synced again immediately before each mutation.
  await writeArtifact(files, intentName, intent);
  stopBeforeMutation?.throwIfAborted();
  await gh.push(intent.branch, intent.head_sha, repository);
  await checkBase();
  await writeArtifact(files, intentName, intent);
  stopBeforeMutation?.throwIfAborted();
  await gh.create(intent.branch, intent.title, intent.body);
  const created = await gh.find(intent.branch);
  if (!created || created.state !== "OPEN")
    throw new Error("Created PR not yet visible");
  return prOutput(created, intent);
}

export async function validateLivePr(
  files: RunFiles,
  found: PullRequest,
  pr: Pr,
) {
  const intent = await loadIntent(files);
  if (!intent || canonicalJson(prOutput(found, intent)) !== canonicalJson(pr))
    throw new Error("Live PR evidence changed");
}

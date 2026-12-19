import { policy, policySha256, type AllowedRule } from "../config/policy.js";
import { expectedDeletedNet } from "../config/deleted-net.js";
import {
  canonicalJson,
  isObject,
  sha256,
  type JsonValue,
} from "../store/canonical-json.js";
import { makeTaskId, type StepId } from "../store/keys.js";
import { cloudPrSnapshotId } from "../store/sonar-pr-identity.js";
import { evaluateEligibility, frozen } from "../picker/eligibility.js";
import { projectPath } from "../witness/coverage.js";
import { reasonsFor, type Reason } from "./reasons.js";
import {
  decode,
  envelopeSchema,
  fixSchema,
  either,
  list,
  one,
  record,
  positive,
  timestamp,
  forkName,
  irSchema,
  patchSchema,
  prSchema,
  runName,
  sonarSchema,
  taskName,
  text,
  witnessSchema,
  diagnosticWitnessSchema,
  type Check,
  type Ir,
  type Patch,
  type Witness,
  type Pr,
  type Sonar,
  type Condition,
} from "./schema.js";

export const localNames = [
  "04-ir.json",
  "06-fix.json",
  "07-patch.diff",
  "07-patch.json",
  "08-witness.json",
] as const;
export const evidenceNames = [
  ...localNames,
  "09-pr.json",
  "10-sonar.json",
] as const;
export type EvidenceName = (typeof evidenceNames)[number];
export type Evidence = Partial<Record<EvidenceName, Buffer>>;
export interface GatePolicy {
  runId: string;
  taskId: string;
  fork: string;
  project: string;
  mode: unknown;
  tiers: readonly number[];
  localSimulation?: true;
}
export type GateResult = {
  decision: "allow" | "refuse" | "would_merge";
  reasons: Reason[];
  hashes: Partial<Record<EvidenceName, string>>;
  policy_sha256: string;
};

export async function loadEvidence(
  read: (name: EvidenceName) => Promise<Buffer | null>,
  remote = true,
): Promise<Evidence> {
  const entries = await Promise.all(
    (remote ? evidenceNames : localNames).map(async (name) => {
      try {
        return [name, await read(name)] as const;
      } catch {
        return [name, null] as const;
      }
    }),
  );
  return Object.fromEntries(entries.filter(([, bytes]) => bytes !== null));
}

export function evidenceHashes(files: Evidence) {
  return Object.fromEntries(
    evidenceNames.flatMap((name) => {
      const bytes = files[name];
      return Buffer.isBuffer(bytes) ? [[name, sha256(bytes)]] : [];
    }),
  ) as GateResult["hashes"];
}

export function readEnvelope<T>(
  bytes: Buffer | undefined,
  ctx: GatePolicy,
  id: StepId,
  check: Check<T>,
) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 8_000_000)
    throw new Error("Missing or oversized evidence");
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed: unknown = JSON.parse(raw);
  // The step writer emits these exact bytes. Re-encoding also rejects duplicate members.
  if (
    raw !== `${canonicalJson(parsed as JsonValue)}\n` ||
    !Buffer.from(raw).equals(bytes)
  )
    throw new Error("Noncanonical saved evidence");
  const env = decode(envelopeSchema, parsed);
  const idem = sha256(
    [ctx.runId, ctx.taskId, id, 1, env.input_sha256].join("\n"),
  );
  if (
    env.step !== id ||
    env.task_id !== ctx.taskId ||
    env.idem_key !== idem ||
    Date.parse(env.finished_at) < Date.parse(env.started_at)
  )
    throw new Error("Wrong saved step identity");
  return { ...env, output: decode(check, env.output) };
}

export const simulationFixSchema = record({
  attempt: positive,
  cannotFix: one(false),
  finishedAt: timestamp,
  status: one("accepted"),
  source: one("benchmark"),
});
export const diagnosticPatchSchema = record({
  kind: one("refused"),
  codes: list(text),
  snapshot: patchSchema,
});

const reportingPatchSchema = either(patchSchema, diagnosticPatchSchema);
type ReportingPatch =
  Patch | { kind: "refused"; codes: string[]; snapshot: Patch };

function readLocalWith<W>(
  files: Evidence,
  ctx: GatePolicy,
  patchCheck: Check<ReportingPatch>,
  witnessCheck: Check<W>,
) {
  const ir = readEnvelope(files["04-ir.json"], ctx, "P4", irSchema);
  const fix = readEnvelope(
    files["06-fix.json"],
    ctx,
    "P6",
    ctx.localSimulation ? simulationFixSchema : fixSchema,
  );
  const patch = readEnvelope(files["07-patch.json"], ctx, "P7", patchCheck);
  const snapshot =
    "snapshot" in patch.output ? patch.output.snapshot : patch.output;
  const witness = readEnvelope(
    files["08-witness.json"],
    ctx,
    "P8",
    witnessCheck,
  );
  const diff = files["07-patch.diff"];
  if (
    !Buffer.isBuffer(diff) ||
    diff.length === 0 ||
    sha256(diff) !== snapshot.diff_sha256
  )
    throw new Error("Patch bytes do not match P7");
  if (
    ![ir, fix, patch].every(
      (e, index) =>
        Date.parse(e.finished_at) <=
        Date.parse([fix, patch, witness][index]!.started_at),
    )
  )
    throw new Error("Out-of-order local evidence");
  return {
    ir: ir.output,
    fix: fix.output,
    patch: snapshot,
    patchRefusals: "codes" in patch.output ? patch.output.codes : [],
    witness: witness.output,
    finishedAt: witness.finished_at,
  };
}

export function readLocal(files: Evidence, ctx: GatePolicy) {
  return readLocalWith(files, ctx, patchSchema, witnessSchema);
}

// These facts can create a local diagnostic PR, but can never authorize a merge.
export function readLocalForDiagnostics(files: Evidence, ctx: GatePolicy) {
  if (!ctx.localSimulation)
    throw new Error("Diagnostic evidence is simulation-only");
  return readLocalWith(
    files,
    ctx,
    reportingPatchSchema,
    diagnosticWitnessSchema,
  );
}

function policyValid(ctx: GatePolicy) {
  return (
    runName(ctx.runId) &&
    taskName(ctx.taskId) &&
    forkName(ctx.fork) &&
    text(ctx.project) &&
    (ctx.mode === "watch" || ctx.mode === "merge") &&
    Array.isArray(ctx.tiers) &&
    new Set(ctx.tiers).size === ctx.tiers.length &&
    ctx.tiers.every((tier) => tier === 1 || tier === 2)
  );
}

function boundIr(ir: Ir, ctx: GatePolicy) {
  return (
    ir.run_id === ctx.runId &&
    ir.task_id === ctx.taskId &&
    makeTaskId(ctx.project, ir.issue.issue_key) === ctx.taskId &&
    ir.repo.fork === ctx.fork &&
    ir.repo.base_sha === ir.repo.sonar_analysis_sha &&
    ir.versions.policy_sha256 === policySha256 &&
    ir.issue.file === ir.target.file &&
    ir.issue.rule === ir.rule.key &&
    projectPath(ir.target.file) &&
    !frozen(ir.target.file) &&
    ir.target.file.endsWith(".py")
  );
}

function allowedRule(ir: Ir, ctx: GatePolicy) {
  const rule = Object.hasOwn(policy.allowlist, ir.rule.key)
    ? policy.allowlist[ir.rule.key as AllowedRule]
    : undefined;
  if (!rule || !ctx.tiers.includes(rule.tier)) return false;
  return (
    ir.rule.tier === rule.tier &&
    ir.rule.name === rule.name &&
    ir.rule.merge === (rule.merge ? "yes" : "no") &&
    ir.rule.shape === (rule.merge ? "constant_extraction" : null)
  );
}

function boundPatch(ir: Ir, patch: Patch, witness: Witness) {
  const keys = ["base_sha", "head_sha", "tree_sha", "diff_sha256"] as const;
  return (
    patch.base_sha === ir.repo.base_sha &&
    patch.head_sha !== patch.base_sha &&
    keys.every((key) => patch[key] === witness[key]) &&
    [patch.files, ir.limits.allowed_paths, witness.files_changed].every(
      (paths) => paths.length === 1 && paths[0] === ir.target.file,
    )
  );
}

function limitsMatch(ir: Ir, patch: Patch) {
  const { limits } = ir;
  const { s1192ChangedLines, otherChangedLines } = policy.limits;
  const maxLines =
    ir.rule.merge === "yes" ? s1192ChangedLines : otherChangedLines;
  const maxNet = expectedDeletedNet(
    ir.issue.rule,
    ir.issue.text_range?.start_line,
    ir.issue.text_range?.end_line,
  );
  const changed = patch.lines_added + patch.lines_deleted;
  return (
    limits.max_changed_lines === maxLines &&
    limits.max_deleted_net === maxNet &&
    limits.max_files === policy.taskIr.maxFiles &&
    limits.max_hunks === policy.taskIr.maxHunks &&
    canonicalJson(limits.frozen_paths) ===
      canonicalJson([...policy.frozenPaths]) &&
    patch.hunks <= limits.max_hunks &&
    changed > 0 &&
    changed <= maxLines &&
    patch.lines_deleted - patch.lines_added <= maxNet
  );
}

function clearRuns(w: Witness) {
  return Object.entries(w.pythons).every(([minor, { base, head }]) => {
    const versions = [base, head];
    const clean = versions.every(
      (run) =>
        !run.timed_out &&
        !run.run_failed &&
        run.failed === 0 &&
        run.errors === 0 &&
        run.collected === run.passed + run.skipped + run.xfailed &&
        Number(run.coverage_pct) <= 100,
    );
    return (
      clean &&
      head.collected >= base.collected &&
      head.skipped <= base.skipped &&
      head.xfailed <= base.xfailed &&
      (minor !== "3.13" || Number(head.coverage_pct) >= 99)
    );
  });
}

function completenessPass(ir: Ir, w: Witness) {
  const c = w.completeness;
  return (
    c.result === "pass" &&
    "listed" in c &&
    c.listed === ir.issue.uses.length &&
    c.listed === ir.issue.use_count &&
    c.listed >= 3 &&
    c.replaced === c.listed &&
    c.missing.length === 0
  );
}

function validators(ir: Ir, w: Witness) {
  if (ir.rule.merge === "no") {
    if (w.shape.result === "none" && w.completeness.result === "none")
      return [];
    return ["R15_EVIDENCE_STALE"];
  }
  const reasons = [];
  if (w.shape.result !== "pass" || w.shape.validator !== "constant_extraction")
    reasons.push("R13_SHAPE_MISMATCH");
  if (!completenessPass(ir, w)) reasons.push("R19_INCOMPLETE_FIX");
  return reasons;
}

function consistentFacts(ir: Ir, w: Witness, attempt: number) {
  const clear = [
    w.changed_asserts,
    w.flaky,
    w.missing_names,
    w.missing_tests,
    w.new_skips,
    w.new_xfails,
    w.newly_failing,
    w.uncovered_lines,
  ].every((items) => items.length === 0);
  return (
    clear &&
    clearRuns(w) &&
    canonicalJson(ir.checks.pythons) ===
      canonicalJson([...policy.checks.pythons]) &&
    ir.budget.attempts === policy.budget.attempts &&
    attempt <= ir.budget.attempts &&
    ir.budget.timeout_s === policy.budget.timeoutS &&
    ir.budget.max_model_requests === policy.budget.maxModelRequests &&
    ir.fixer.model === policy.taskIr.fixerModel
  );
}

function outsideAllowlist(ir: Ir, ctx: GatePolicy) {
  const eligibility = evaluateEligibility(ir.issue, {
    projectKey: ctx.project,
    earlierVerdicts: [],
  });
  return !eligibility.eligible && eligibility.reason === "R18_RULE_NOT_ALLOWED";
}

function localReasons(local: ReturnType<typeof readLocal>, ctx: GatePolicy) {
  const { ir, fix, patch, witness } = local;
  const reasons = [...witness.reasons, ...validators(ir, witness)];
  if (outsideAllowlist(ir, ctx) || !allowedRule(ir, ctx))
    reasons.push("R18_RULE_NOT_ALLOWED");
  const bound =
    boundIr(ir, ctx) &&
    boundPatch(ir, patch, witness) &&
    limitsMatch(ir, patch);
  if (
    !bound ||
    (!witness.reasons.length && !consistentFacts(ir, witness, fix.attempt))
  )
    reasons.push("R15_EVIDENCE_STALE");
  return reasonsFor(reasons);
}

function result(
  files: Evidence,
  reasons: Reason[],
  decision: GateResult["decision"],
): GateResult {
  return {
    decision: reasons.length ? "refuse" : decision,
    reasons,
    hashes: evidenceHashes(files),
    policy_sha256: policySha256,
  };
}
function extractedReasons(
  files: Evidence,
  ctx: GatePolicy,
  name: EvidenceName,
  step: StepId,
  key: string,
) {
  try {
    const { output } = readEnvelope(files[name], ctx, step, isObject);
    const supplied: unknown = output[key];
    return Array.isArray(supplied) ? supplied.filter(text) : [];
  } catch {
    return [];
  }
}

function diagnosticRefusal(files: Evidence, ctx: GatePolicy) {
  if (!ctx.localSimulation || !policyValid(ctx)) return null;
  try {
    const local = readLocalForDiagnostics(files, ctx);
    const reasons = reasonsFor([
      ...local.patchRefusals,
      ...local.witness.reasons,
      ...(outsideAllowlist(local.ir, ctx) ? ["R18_RULE_NOT_ALLOWED"] : []),
    ]);
    return result(
      files,
      reasons.length ? reasons : ["R15_EVIDENCE_STALE"],
      "refuse",
    );
  } catch {
    return null;
  }
}

export function localDecision(files: Evidence, ctx: GatePolicy): GateResult {
  try {
    if (!policyValid(ctx)) throw new Error("Invalid gate policy context");
    const local = readLocal(files, ctx);
    return result(files, localReasons(local, ctx), "would_merge");
  } catch {
    const reasons = reasonsFor([
      "R15_EVIDENCE_STALE",
      ...extractedReasons(files, ctx, "07-patch.json", "P7", "codes"),
      ...extractedReasons(files, ctx, "08-witness.json", "P8", "reasons"),
    ]);
    return diagnosticRefusal(files, ctx) ?? result(files, reasons, "refuse");
  }
}

function passedCondition(condition: Condition) {
  if (condition.status !== "OK" || condition.actualValue === "not_evaluated")
    return false;
  const actual = Number(condition.actualValue);
  const threshold = Number(condition.errorThreshold);
  return condition.comparator === "GT"
    ? actual <= threshold
    : actual >= threshold;
}

function boundRemote(pr: Pr, sonar: Sonar, patch: Patch, ctx: GatePolicy) {
  const snapshot = cloudPrSnapshotId(
    sonar.pr_number,
    sonar.pull_request_id,
    sonar.analysed_sha,
    sonar.analysed_at,
  );
  const remotePr =
    sonar.pr_url === pr.url &&
    sonar.branch === `hg/${ctx.runId.slice(-4)}/${ctx.taskId}`;
  return (
    remotePr &&
    sonar.analysis_id === snapshot &&
    pr.head_sha === patch.head_sha &&
    sonar.analysed_sha === patch.head_sha &&
    sonar.pr_number === pr.pr_number &&
    sonar.project === ctx.project &&
    pr.url === `https://github.com/${ctx.fork}/pull/${pr.pr_number}` &&
    Date.parse(sonar.analysed_at) >= Date.parse(pr.created_at)
  );
}

function remoteReasons(pr: Pr, sonar: Sonar, patch: Patch, ctx: GatePolicy) {
  const reasons = [...sonar.reasons];
  if (!boundRemote(pr, sonar, patch, ctx)) reasons.push("R15_EVIDENCE_STALE");
  const metrics = sonar.conditions.map((condition) => condition.metricKey);
  if (
    sonar.gate_status !== "OK" ||
    !metrics.length ||
    new Set(metrics).size !== metrics.length ||
    !sonar.conditions.every(passedCondition)
  )
    reasons.push("R01_GATE_NOT_PASSED");
  if (sonar.new_issues !== 0) reasons.push("R02_NEW_ISSUES");
  return reasons;
}

export function decide(files: Evidence, ctx: GatePolicy): GateResult {
  const initial = localDecision(files, ctx);
  if (initial.decision === "refuse") return initial;
  try {
    if (
      Object.keys(files).some(
        (key) => !evidenceNames.some((name) => name === key),
      )
    )
      throw new Error("Unexpected evidence file");
    const { patch, ir, finishedAt } = readLocal(files, ctx);
    const pr = readEnvelope(files["09-pr.json"], ctx, "P9", prSchema).output;
    const sonar = readEnvelope(
      files["10-sonar.json"],
      ctx,
      "P10",
      sonarSchema,
    ).output;
    const reasons = remoteReasons(pr, sonar, patch, ctx);
    if (Date.parse(pr.created_at) + 999 < Date.parse(finishedAt))
      reasons.push("R15_EVIDENCE_STALE");
    return result(
      files,
      reasonsFor(reasons),
      ctx.mode === "merge" && ir.rule.merge === "yes" ? "allow" : "would_merge",
    );
  } catch {
    return result(
      files,
      reasonsFor([
        "R15_EVIDENCE_STALE",
        ...extractedReasons(files, ctx, "10-sonar.json", "P10", "reasons"),
      ]),
      "refuse",
    );
  }
}

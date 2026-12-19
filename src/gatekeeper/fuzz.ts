import { readFile } from "node:fs/promises";
import {
  canonicalJson,
  isObject,
  type JsonValue,
} from "../store/canonical-json.js";
import { makeStepIdentity } from "../store/keys.js";
import { reasonCodes } from "./reasons.js";
import {
  decide,
  evidenceNames,
  loadEvidence,
  readLocal,
  type Evidence,
  type EvidenceName,
  type GatePolicy,
} from "./evidence.js";
import { admittedAction, authorized } from "./guard.js";
import { checkPullRequest, createSonar } from "../tools/sonar-check.js";

const fixtures = new URL("../../test/fixtures/", import.meta.url);
export const h09Policy = {
  runId: "20261219T151153-a520",
  taskId: "a3a12c09fa38",
  fork: "suryaprasanthcse/arrow",
  project: "suryaprasanthcse_arrow",
  mode: "merge",
  tiers: [1, 2],
} satisfies GatePolicy;
export function fixtureResponse(name: string) {
  return readFile(new URL(`services/${name}`, fixtures), "utf8");
}
function envelope(
  ctx: GatePolicy,
  step: "P9" | "P10",
  output: JsonValue,
  time: string,
) {
  const key = makeStepIdentity({
    runId: ctx.runId,
    taskId: ctx.taskId,
    step,
    version: 1,
    reads: output,
  });
  return encode({
    schema: "hg.step/1",
    step,
    step_version: 1,
    task_id: ctx.taskId,
    idem_key: key.idemKey,
    input_sha256: key.inputSha256,
    started_at: time,
    finished_at: time,
    status: "done",
    output,
  });
}
const encode = (value: JsonValue) => Buffer.from(`${canonicalJson(value)}\n`);

export async function fixtureEvidence(ctx = h09Policy): Promise<Evidence> {
  const files = await loadEvidence(
    (name) => readFile(new URL(`evidence/H09/${name}`, fixtures)),
    false,
  );
  const { patch, finishedAt } = readLocal(files, ctx);
  const pr = JSON.parse(await fixtureResponse("gh-pr-closed.json"));
  const prs = JSON.parse(await fixtureResponse("sonar-pr-list-arrow.json"));
  // These service captures are from S8, not H09. Relate their observed fields to the H09 snapshot in memory only.
  pr.headRefOid = patch.head_sha;
  pr.createdAt = finishedAt;
  prs.pullRequests[0].commit.sha = pr.headRefOid;
  prs.pullRequests[0].branch = `hg/${ctx.runId.slice(-4)}/${ctx.taskId}`;
  prs.pullRequests[0].analysisDate = finishedAt.replace("Z", "+0000");
  const fetcher: typeof fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/project_pull_requests/list") return Response.json(prs);
    if (path === "/api/qualitygates/project_status")
      return new Response(await fixtureResponse("sonar-gate-ok.json"));
    if (path === "/api/issues/search")
      return new Response(await fixtureResponse("sonar-pr-issues-none.json"));
    throw new Error("Unexpected fixture endpoint");
  };
  const time = Date.parse(finishedAt);
  const sonar = await checkPullRequest(
    createSonar(ctx.project, fetcher),
    pr.number,
    pr.headRefOid,
    time,
    {
      now: () => time,
      sleep: () => Promise.reject(new Error("Unexpected fixture poll")),
    },
  );
  const ir = JSON.parse(files["04-ir.json"]!.toString());
  files["09-pr.json"] = envelope(
    ctx,
    "P9",
    {
      pr_number: pr.number,
      head_sha: pr.headRefOid,
      created_at: pr.createdAt,
      url: pr.url,
      anchor: { seq: 1, hash: ir.idem_key },
    },
    finishedAt,
  );
  files["10-sonar.json"] = envelope(ctx, "P10", sonar, finishedAt);
  return files;
}

type Location = Array<string | number>;
function* fields(
  value: JsonValue,
  path: Location = [],
): Generator<{ path: Location; value: JsonValue }> {
  if (path.length) yield { path, value };
  if (Array.isArray(value)) {
    for (const [i, child] of value.entries())
      yield* fields(child, [...path, i]);
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value))
      yield* fields(child, [...path, key]);
  }
}

function* statusVariants(key: string | number, value: JsonValue) {
  if (key === "status" || key === "result") yield "unknown";
  if (key === "result")
    yield* ["none", "fail"].filter((other) => other !== value);
  if (key === "gate_status" || key === "status")
    yield* ["ERROR", "NONE", "WARN", "", "ok"].filter(
      (other) => other !== value,
    );
}

function* replacements(
  key: string | number,
  value: JsonValue,
): Generator<JsonValue | undefined> {
  yield undefined;
  yield null;
  yield typeof value === "string" ? 17 : "wrong type";
  if (typeof value === "string" && /(?:sha|hash|idem_key)/u.test(String(key)))
    yield `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`;
  yield* statusVariants(key, value);
  if (key === "new_issues") yield 1;
  if (key === "key" && value === "python:S1192") yield "S1192";
  if (key === "reasons")
    for (const code of [...reasonCodes, "R99_UNKNOWN"]) yield [code];
}

function mutated(
  root: JsonValue,
  parts: Location,
  replacement: JsonValue | undefined,
) {
  const copy = structuredClone(root);
  const parent = parts
    .slice(0, -1)
    .reduce<JsonValue>(
      (at, key) => (at as Record<string, JsonValue>)[key]!,
      copy,
    );
  const key = parts.at(-1)!;
  if (replacement !== undefined)
    (parent as Record<string, JsonValue>)[key] = replacement;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete (parent as Record<string, JsonValue>)[key];
  return encode(copy);
}

function* variants(name: EvidenceName, raw: Buffer) {
  yield { label: "missing", bytes: undefined };
  yield { label: "empty", bytes: Buffer.alloc(0) };
  yield { label: "halved", bytes: raw.subarray(0, Math.floor(raw.length / 2)) };
  if (!name.endsWith(".json")) return;
  const root: JsonValue = JSON.parse(raw.toString());
  for (const field of fields(root)) {
    for (const replacement of replacements(field.path.at(-1)!, field.value)) {
      if (
        canonicalJson(field.value) === canonicalJson(replacement ?? null) &&
        replacement !== undefined
      )
        continue;
      yield {
        label: field.path.join("."),
        bytes: mutated(root, field.path, replacement),
      };
    }
  }
}

export async function gateFuzz() {
  const files = await fixtureEvidence();
  const approved = decide(files, h09Policy);
  if (approved.decision !== "allow" || !authorized(files, h09Policy, approved))
    throw new Error("Unchanged evidence did not allow before fuzz");
  let mergeCalls = 0;
  let total = 0;
  async function mustRefuse(label: string, variant: Evidence, ctx: GatePolicy) {
    const outcome = await admittedAction(
      async () => authorized(variant, ctx, approved),
      async () => {
        mergeCalls += 1;
      },
    );
    if (!outcome.refused) throw new Error(`Variant allowed: ${label}`);
    total += 1;
  }
  for (const name of evidenceNames) {
    for (const { label, bytes } of variants(name, files[name]!)) {
      const variant = { ...files };
      if (bytes === undefined) delete variant[name];
      else variant[name] = bytes;
      await mustRefuse(`${name}: ${label}`, variant, h09Policy);
    }
  }
  for (const name of evidenceNames) {
    const hash = approved.hashes[name]!;
    const altered = {
      ...approved,
      hashes: {
        ...approved.hashes,
        [name]: `${hash[0] === "0" ? "1" : "0"}${hash.slice(1)}`,
      },
    };
    const outcome = await admittedAction(
      async () => authorized(files, h09Policy, altered),
      async () => {
        mergeCalls += 1;
      },
    );
    if (!outcome.refused)
      throw new Error(`Altered saved hash allowed: ${name}`);
    total += 1;
  }
  await mustRefuse("watch", files, { ...h09Policy, mode: "watch" });
  if (!authorized(files, h09Policy, approved) || mergeCalls !== 0)
    throw new Error("Unchanged evidence did not allow after fuzz");
  return { variants: total, mergeCalls };
}

export async function gateFuzzCommand(
  args: string[],
  output: (line: string) => void,
) {
  if (args.length) {
    output("Usage: nightshift gate-fuzz");
    return 2;
  }
  try {
    const result = await gateFuzz();
    output(`variants: ${result.variants}\nmerge calls: ${result.mergeCalls}`);
    return 0;
  } catch (error) {
    output(error instanceof Error ? error.message : "gate-fuzz failed");
    return 1;
  }
}

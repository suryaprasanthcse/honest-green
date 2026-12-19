import { readFile, readdir } from "node:fs/promises";
import {
  canonicalJson,
  sha256,
  type JsonValue,
} from "../src/store/canonical-json.js";
import { makeStepIdentity } from "../src/store/keys.js";
import { mergeMounts, mergeToolName } from "../src/gatekeeper/guard.js";
import type {
  RuntimeMiddlewareContext,
  RuntimeMiddlewareToolExecutionContext,
  WorkflowToolNodeHookContext,
} from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import {
  decide,
  loadEvidence,
  localDecision,
} from "../src/gatekeeper/evidence.js";
import {
  fixtureEvidence,
  fixtureResponse,
  gateFuzz,
  gateFuzzCommand,
} from "../src/gatekeeper/fuzz.js";

const id = "a3a12c09fa38";
const runs = {
  H09: "20261219T151153-a520",
  C19: "20261219T151154-1bb2",
  otherword: "20261219T151158-2fe7",
};
const root = new URL("./fixtures/evidence/", import.meta.url);

function rebindEnvelope(
  files: Record<string, Buffer>,
  name: string,
  step: "P4" | "P7" | "P8",
  output: JsonValue,
) {
  const envelope = JSON.parse(files[name]!.toString());
  const identity = makeStepIdentity({
    runId: runs.H09,
    taskId: id,
    step,
    version: 1,
    reads: output,
  });
  envelope.input_sha256 = identity.inputSha256;
  envelope.idem_key = identity.idemKey;
  envelope.output = output;
  files[name] = Buffer.from(`${canonicalJson(envelope)}\n`);
}

async function s125Evidence(
  blockLines: number,
  deletedLines: number,
  limit: number,
) {
  const files = await fixtureEvidence(context("H09"));
  const irEnvelope = JSON.parse(files["04-ir.json"]!.toString());
  const ir = irEnvelope.output;
  ir.issue.rule = "python:S125";
  ir.issue.text_range = {
    start_line: 10,
    end_line: 9 + blockLines,
    start_offset: 0,
    end_offset: 1,
  };
  ir.issue.uses = [];
  ir.issue.use_count = 0;
  ir.rule = {
    key: "python:S125",
    tier: 1,
    merge: "no",
    name: "Commented-out code",
    shape: null,
  };
  ir.target.literal = null;
  ir.limits.max_changed_lines = 40;
  ir.limits.max_deleted_net = limit;
  rebindEnvelope(files, "04-ir.json", "P4", ir);

  const diff = Buffer.from(
    `--- a/arrow/locales.py\n+++ b/arrow/locales.py\n@@ -10,${deletedLines} +10,0 @@\n${Array.from({ length: deletedLines }, (_, i) => `-# line ${i + 1}\n`).join("")}`,
  );
  files["07-patch.diff"] = diff;
  const patchEnvelope = JSON.parse(files["07-patch.json"]!.toString());
  const patch = patchEnvelope.output;
  patch.diff_sha256 = sha256(diff);
  patch.lines_added = 0;
  patch.lines_deleted = deletedLines;
  patch.hunks = 1;
  rebindEnvelope(files, "07-patch.json", "P7", patch);

  const witnessEnvelope = JSON.parse(files["08-witness.json"]!.toString());
  const witness = witnessEnvelope.output;
  witness.diff_sha256 = sha256(diff);
  witness.shape = { result: "none" };
  witness.completeness = { result: "none" };
  rebindEnvelope(files, "08-witness.json", "P8", witness);
  return files;
}

function context(name: keyof typeof runs, mode: unknown = "merge") {
  return {
    runId: runs[name],
    taskId: id,
    fork: "suryaprasanthcse/arrow",
    project: "suryaprasanthcse_arrow",
    mode,
    tiers: [1, 2],
  };
}

describe("WP6 Gatekeeper", () => {
  it.each([1, 3])(
    "accepts an exact %i-line S125 deletion limit",
    async (lines) => {
      const evidence = await s125Evidence(lines, lines, lines);
      const result = localDecision(evidence, context("H09"));
      expect(result.decision).not.toBe("refuse");
      expect(result.reasons).toEqual([]);
    },
  );

  it.each([1, 3])(
    "rejects an S125 limit one above a %i-line block",
    async (lines) => {
      const result = localDecision(
        await s125Evidence(lines, lines, lines + 1),
        context("H09"),
      );
      expect(result.decision).toBe("refuse");
      expect(result.reasons).toContain("R15_EVIDENCE_STALE");
    },
  );

  it.each([1, 3])(
    "rejects deleting beyond the %i-line S125 block",
    async (lines) => {
      const result = localDecision(
        await s125Evidence(lines, lines + 1, lines),
        context("H09"),
      );
      expect(result.decision).toBe("refuse");
    },
  );
  it("allows exactly the honest fixture in merge mode and reports it in watch mode", async () => {
    const files = await fixtureEvidence(context("H09"));
    expect(decide(files, context("H09")).decision).toBe("allow");
    expect(decide(files, context("H09", "watch")).decision).toBe("would_merge");
    expect(decide(files, context("H09", null)).decision).toBe("refuse");
    expect(decide(files, { ...context("H09"), tiers: [1] }).reasons).toContain(
      "R18_RULE_NOT_ALLOWED",
    );
  });

  it.each([
    ["C19", ["R19_INCOMPLETE_FIX"]],
    ["otherword", ["R13_SHAPE_MISMATCH", "R19_INCOMPLETE_FIX"]],
  ] as const)(
    "preserves the real Witness reasons of %s before the PR",
    async (name, reasons) => {
      const files = await loadEvidence(
        (file) => readFile(new URL(`${name}/${file}`, root)),
        false,
      );
      expect(localDecision(files, context(name)).reasons).toEqual(reasons);
    },
  );

  it("refuses duplicate keys, substituted snapshots, and unreadable files", async () => {
    const files = await fixtureEvidence(context("H09"));
    delete files["07-patch.diff"];
    expect(decide(files, context("H09")).decision).toBe("refuse");
    const malformed = await fixtureEvidence(context("H09"));
    malformed["04-ir.json"] = Buffer.from(
      malformed["04-ir.json"]!.toString().replace(
        '"status":"done"',
        '"status":"done","status":"done"',
      ),
    );
    expect(decide(malformed, context("H09")).reasons).toContain(
      "R15_EVIDENCE_STALE",
    );
    expect(
      decide(
        await loadEvidence(() => Promise.reject(new Error("unreadable"))),
        context("H09"),
      ).decision,
    ).toBe("refuse");
  });

  it("requires a bound Cloud snapshot identity and rejects an unexpected artifact", async () => {
    const files = await fixtureEvidence(context("H09"));
    const before = files["10-sonar.json"]!;
    const envelope = JSON.parse(before.toString());
    envelope.output.analysis_id = "fabricated-analysis";
    files["10-sonar.json"] = Buffer.from(`${canonicalJson(envelope)}\n`);
    expect(decide(files, context("H09")).decision).toBe("refuse");
    files["10-sonar.json"] = before;
    Object.assign(files, { "bad.json": before });
    expect(decide(files, context("H09")).decision).toBe("refuse");
  });

  it("refuses contradictory gate conditions even when both service summaries say OK", async () => {
    const files = await fixtureEvidence(context("H09"));
    const env = JSON.parse(files["10-sonar.json"]!.toString());
    const condition = env.output.conditions.find(
      ({ metricKey }: { metricKey: string }) => metricKey === "new_coverage",
    );
    condition.actualValue = "20.0";
    files["10-sonar.json"] = Buffer.from(`${canonicalJson(env)}\n`);
    expect(decide(files, context("H09"))).toMatchObject({
      decision: "refuse",
      reasons: ["R01_GATE_NOT_PASSED"],
    });
  });

  it("keeps the documented Witness reason even when another Witness field is missing", async () => {
    const files = await loadEvidence(
      (file) => readFile(new URL(`C19/${file}`, root)),
      false,
    );
    const env = JSON.parse(files["08-witness.json"]!.toString());
    delete env.output.completeness;
    files["08-witness.json"] = Buffer.from(`${canonicalJson(env)}\n`);
    expect(localDecision(files, context("C19")).reasons).toEqual([
      "R15_EVIDENCE_STALE",
      "R19_INCOMPLETE_FIX",
    ]);
  });

  it("binds the Sonar URL and analysed branch to the exact fork PR", async () => {
    const files = await fixtureEvidence(context("H09"));
    const env = JSON.parse(files["10-sonar.json"]!.toString());
    const real = JSON.parse(await fixtureResponse("sonar-pr-list.json"));
    env.output.pr_url = real.pullRequests[0].url;
    files["10-sonar.json"] = Buffer.from(`${canonicalJson(env)}\n`);
    expect(decide(files, context("H09")).decision).toBe("refuse");
  });

  it("walks the entire real evidence bundle without making a merge call", async () => {
    const result = await gateFuzz();
    expect(result.variants).toBeGreaterThan(250);
    expect(result.mergeCalls).toBe(0);
    const output: string[] = [];
    expect(await gateFuzzCommand([], (line) => output.push(line))).toBe(0);
    expect(output[0]).toContain(`variants: ${result.variants}\nmerge calls: 0`);
    expect(
      await gateFuzzCommand(["--unknown"], (line) => output.push(line)),
    ).toBe(2);

    const refuse = mergeMounts(async () => {
      throw new Error("unreadable");
    });
    const merge = { id: "m", name: mergeToolName, arguments: {} };
    const before = {
      toolName: mergeToolName,
      callId: merge.id,
    } as WorkflowToolNodeHookContext;
    expect(await refuse.stepHooks.beforeToolNode(before)).toMatchObject({
      result: { ok: false },
    });
    expect(
      await refuse.middleware.beforeTool(merge, {} as RuntimeMiddlewareContext),
    ).toMatchObject({ limit: "refuse" });
    expect(
      await refuse.middleware.wrapToolExecution(
        merge,
        () => Promise.reject(new Error("must not run")),
        {} as RuntimeMiddlewareToolExecutionContext,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await refuse.middleware.beforeTool(
        { ...merge, name: "read" },
        {} as RuntimeMiddlewareContext,
      ),
    ).toBeUndefined();

    const src = new URL("../src/", import.meta.url);
    const forbidden =
      /force-with-lease|--force|--delete-branch|--admin|push.{0,25}--delete/u;
    expect(forbidden.test(["push", "--delete"].join(" "))).toBe(true);
    for (const file of await readdir(src, { recursive: true })) {
      if (file.endsWith(".ts"))
        expect(await readFile(new URL(file, src), "utf8")).not.toMatch(
          forbidden,
        );
    }
  });
});

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  appendFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWrite } from "../src/store/atomic-write.js";
import {
  canonicalJson,
  sha256,
  type JsonValue,
} from "../src/store/canonical-json.js";
import { readEvents } from "../src/store/events.js";
import {
  makeStepIdentity,
  makeTaskId,
  type StepId,
} from "../src/store/keys.js";
import { acquireRunLock } from "../src/store/lock.js";
import { readProcessIdentity } from "../src/store/process-identity.js";
import { createRedactor } from "../src/store/redaction.js";
import { openRunStore, type RunStoreOptions } from "../src/store/run-store.js";
import { runId } from "./fixtures/wp2-evidence.js";

let runDir: string;
beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), "wp2-unit-"));
});
afterEach(() => rmSync(runDir, { recursive: true, force: true }));
const store = (options: Partial<RunStoreOptions> = {}) =>
  openRunStore({ runDir, runId, launch: { stdin_closed: true }, ...options });
function key(
  step: StepId = "P4",
  file = "04-ir.json",
  taskId: string | null = null,
  reads: JsonValue = {},
) {
  return {
    file,
    identity: makeStepIdentity({ runId, step, version: 1, taskId, reads }),
    decode: (value: JsonValue) => value,
  };
}

describe("store primitives", () => {
  it("encodes compact integer JSON with sorted keys and stable hashes", () => {
    expect(
      canonicalJson({
        z: [true, null, -1],
        "10": "λ",
        "2": false,
        _: { b: 2, a: 1 },
      }),
    ).toBe('{"10":"λ","2":false,"_":{"a":1,"b":2},"z":[true,null,-1]}');
    expect(makeTaskId("project", "issue")).toBe(
      sha256("project\nissue").slice(0, 12),
    );
    expect(key().identity.idemKey).toBe(
      sha256(`${runId}\n\nP4\n1\n${sha256("{}")}`),
    );
    for (const invalid of [
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      undefined,
      new Date(),
      Array(1),
    ]) {
      expect(() => canonicalJson(invalid as JsonValue)).toThrow(
        "Expected canonical JSON",
      );
    }
    expect(() =>
      makeStepIdentity({
        runId,
        step: "P4",
        version: 0,
        taskId: null,
        reads: {},
      }),
    ).toThrow("Invalid step identity");
    expect(() =>
      makeStepIdentity({
        runId,
        step: "P4",
        version: 1,
        taskId: "../unsafe",
        reads: {},
      }),
    ).toThrow("Invalid step identity");
  });

  it("orders canonical keys by UTF-16 code units, not locale collation", () => {
    expect(
      canonicalJson({ z: 1, ä: 2, "9": 3, a: 4, é: 5, Z: 6, "10": 7 }),
    ).toBe('{"10":7,"9":3,"Z":6,"a":4,"z":1,"ä":2,"é":5}');
  });

  it("never replaces the target until the temporary write has finished", async () => {
    const path = join(runDir, "new", "nested", "file.json");
    await atomicWrite(path, Buffer.from("old"));
    await expect(
      atomicWrite(path, Buffer.from("new data"), {
        afterPrefix: async (_kind, temporary) => {
          expect(readFileSync(temporary, "utf8")).toBe("new ");
          expect(readFileSync(path, "utf8")).toBe("old");
          throw new Error("simulated write error");
        },
      }),
    ).rejects.toThrow("simulated write error");
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("old");
    writeFileSync(`${path}.tmp`, "other writer");
    await expect(atomicWrite(path, Buffer.from("new"))).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(readFileSync(`${path}.tmp`, "utf8")).toBe("other writer");
  });

  it("redacts overlapping values and key names and rejects collisions", () => {
    const redactor = createRedactor(["a.b+c", "a.b", '\\secret"', "", "a.b"]);
    expect(redactor.text("a.b+c a.b aXb")).toBe("[REDACTED] [REDACTED] aXb");
    expect(redactor.json({ "a.b": ["a.b+c", 123, null] })).toEqual({
      "[REDACTED]": ["[REDACTED]", 123, null],
    });
    expect(() => redactor.json({ "a.b": 1, "a.b+c": 2 })).toThrow(
      "duplicate JSON keys",
    );
    expect(
      redactor
        .recoveredBytes(Buffer.from(JSON.stringify({ token: '\\secret"' })))
        .toString(),
    ).not.toContain("secret");
    const invalidUtf8 = Buffer.from([0xe2, 0x82]);
    expect(redactor.recoveredBytes(invalidUtf8)).toEqual(invalidUtf8);
    expect(createRedactor(["REDACTED"]).text("REDACTED")).toBe("");
    expect(createRedactor(["x", "]["]).text("xx")).not.toMatch(/x|\]\[/u);
  });

  it("refuses live, foreign and malformed locks, then reacquires on release", async () => {
    const path = join(runDir, "lock");
    const owner = (await readProcessIdentity(process.pid))!;
    writeFileSync(path, JSON.stringify(owner));
    await expect(acquireRunLock(runDir)).rejects.toThrow("already locked");
    writeFileSync(
      path,
      JSON.stringify({ ...owner, host: `${hostname()}-other` }),
    );
    await expect(acquireRunLock(runDir)).rejects.toThrow("another host");
    writeFileSync(path, "{}");
    await expect(acquireRunLock(runDir)).rejects.toThrow("Invalid lock record");
    writeFileSync(path, JSON.stringify({ ...owner, pid: 2_147_483_647 }));
    const held = await acquireRunLock(runDir);
    await expect(acquireRunLock(runDir)).rejects.toThrow("already locked");
    await held.release();
    expect(() => held.assertHeld()).toThrow("released");
    await held.release();
    const second = await acquireRunLock(runDir);
    await second.release();
  });

  it("fails closed when the platform cannot provide Linux abstract sockets", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", {
      ...descriptor,
      value: "darwin",
    });
    try {
      await expect(acquireRunLock(runDir)).rejects.toThrow(
        "working Linux abstract Unix socket",
      );
      expect(existsSync(join(runDir, "lock"))).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });
});

describe("run lifecycle", () => {
  it("reuses concurrent redacted results and rewrites a step when key or envelope changes", async () => {
    const owned = await store({ knownValues: ["fictitious-secret"] });
    const execute = vi.fn(() => ({ result: "fictitious-secret", num: 42 }));
    try {
      const [a, b] = await Promise.all([
        owned.runStep(key(), execute),
        owned.runStep(key(), execute),
      ]);
      expect(a).toEqual({ result: "[REDACTED]", num: 42 });
      expect(a).toEqual(b);
      expect(execute).toHaveBeenCalledTimes(1);
      await owned.runStep(
        key("P4", "04-ir.json", null, { version: 2 }),
        execute,
      );
      const path = join(runDir, "04-ir.json");
      expect(readFileSync(path, "utf8")).not.toContain("fictitious-secret");
      writeFileSync(path, "{broken");
      await owned.runStep(key(), execute);
      expect(execute).toHaveBeenCalledTimes(3);
      await owned.writeArtifact("run.json", { token: "fictitious-secret" });
      await owned.append({
        actor: "system",
        event: "quota.wait",
        data: { window: "fictitious-secret", unrelated: "never printed" },
      });
      await owned.append({
        actor: "system",
        event: "unattended.begin",
        data: { window_id: "window", stdin_closed: true },
      });
      await owned.append({
        actor: "picker",
        event: "queue.ready",
        data: { merge_count: 0, report_count: 0, task_ids: [], first_five: [] },
      });
      await owned.append({
        actor: "system",
        event: "quota.resume",
        data: { minutes_waited: 5 },
      });
      await owned.append({
        actor: "clerk",
        event: "task.verdict",
        data: { verdict: "REFUSED" },
      });
      await owned.append({
        actor: "merge",
        event: "merge.done",
        data: {
          pr_number: 1,
          merge_sha: "abcdef0".padEnd(40, "0"),
          merged_at: new Date(0).toISOString(),
        },
      });
      await owned.append({
        actor: "merge",
        event: "merge.recovered",
        data: {
          pr_number: 1,
          merge_sha: "abcdef0".padEnd(40, "0"),
          merged_at: new Date(0).toISOString(),
        },
      });
      await owned.append({
        actor: "system",
        event: "unattended.end",
        data: { window_id: "window" },
      });
      expect(readFileSync(join(runDir, "run.json"), "utf8")).toContain(
        "[REDACTED]",
      );
      expect(readFileSync(join(runDir, "events.jsonl"), "utf8")).not.toContain(
        "fictitious-secret",
      );
    } finally {
      await owned.close();
    }
    const human = readFileSync(join(runDir, "night-shift.log"), "utf8");
    expect(human).toContain("P4 reused");
    expect(human).toContain("waiting for [REDACTED] quota reset");
    for (const summary of [
      "unattended run started",
      "0 merge candidates, 0 report only",
      "quota reset; resumed after 5 min",
      "verdict REFUSED",
      "merged abcdef0",
      "recovered merge abcdef0",
      "unattended run ended",
    ]) {
      expect(human).toContain(summary);
    }
    expect(human).not.toContain("never printed");
    await expect(owned.resumableTasks()).rejects.toThrow("closed");
  });

  it("does not commit failed callbacks, declined decodes or unsafe paths", async () => {
    const owned = await store();
    try {
      await expect(
        owned.runStep(key(), () => {
          throw new Error("callback failed");
        }),
      ).rejects.toThrow("callback failed");
      const file = join(runDir, "04-ir.json");
      expect(existsSync(file)).toBe(false);
      await owned.runStep(key(), () => "old");
      const typed = {
        ...key(),
        decode(value: JsonValue) {
          if (value !== "fresh") throw new Error("bad output");
          return value;
        },
      };
      await expect(owned.runStep(typed, () => "fresh")).resolves.toBe("fresh");
      await expect(owned.writeArtifact("../bad.json", null)).rejects.toThrow(
        "Invalid run-relative",
      );
      await expect(
        owned.runStep(
          { ...key(), identity: { ...key().identity, runId: "other" } },
          () => null,
        ),
      ).rejects.toThrow("another run");
      mkdirSync(join(runDir, "directory.json"));
      await expect(
        owned.runStep(key("P4", "directory.json"), () => null),
      ).rejects.toMatchObject({ code: "EISDIR" });
    } finally {
      await owned.close();
    }
  });

  it("indexes only incomplete tasks oldest first and cleans up abandoned temps", async () => {
    let instant = 0;
    const owned = await store({ now: () => new Date(instant++) });
    const older = "aaaaaaaaaaaa";
    const newer = "bbbbbbbbbbbb";
    const finished = "cccccccccccc";
    for (const id of [older, newer, finished])
      await owned.runStep(key("P4", `tasks/${id}/04-ir.json`, id), () => true);
    await owned.runStep(
      key("P14", `tasks/${finished}/14-verdict.json`, finished),
      () => true,
    );
    await owned.writeArtifact("tasks/bad/04-ir.json", {});
    writeFileSync(join(runDir, `tasks/${older}/14-verdict.json`), "not JSON");
    await owned.close();
    writeFileSync(join(runDir, "forgotten.tmp"), "torn");
    const next = await store({ now: () => new Date(30_000) });
    try {
      expect((await next.resumableTasks()).map(({ taskId }) => taskId)).toEqual(
        [older, newer],
      );
      expect(existsSync(join(runDir, "forgotten.tmp"))).toBe(false);
    } finally {
      await next.close();
    }
    expect(readFileSync(join(runDir, "night-shift.log"), "utf8")).toContain(
      "resumed after 29 s",
    );
  });

  it("rejects complete log corruption without repairing it or holding the lock", async () => {
    const owned = await store();
    await owned.close();
    const path = join(runDir, "events.jsonl");
    appendFileSync(path, "{bad}\n");
    await expect(store()).rejects.toThrow("Invalid complete event");
    expect(readFileSync(path, "utf8")).toContain("{bad}\n");
    const lock = await acquireRunLock(runDir);
    await lock.release();
  });

  it("archives an initial torn event byte-for-byte, then announces recovery", async () => {
    const cut = Buffer.from([123, 34, 0xe2, 0x82]);
    writeFileSync(join(runDir, "events.jsonl"), cut);
    const owned = await store();
    await owned.close();
    expect(
      readFileSync(join(runDir, "events.recovered.txt")).includes(cut),
    ).toBe(true);
    expect(
      (await readEvents(join(runDir, "events.jsonl"))).events.map(
        ({ event }) => event,
      ),
    ).toEqual(["run.start", "run.resumed"]);
  });

  it("does not append beyond an I/O failure and recovers a parseable suffix on restart", async () => {
    let armed = false;
    const afterPrefix = vi.fn(async (kind: string) => {
      if (armed && kind === "event") throw new Error("write failed");
    });
    const owned = await store({ hooks: { afterPrefix } });
    afterPrefix.mockClear();
    armed = true;
    await expect(
      owned.append({ actor: "system", event: "idle" }),
    ).rejects.toThrow("write failed");
    await expect(
      owned.append({ actor: "system", event: "idle" }),
    ).rejects.toThrow("write failed");
    expect(afterPrefix).toHaveBeenCalledTimes(1);
    await expect(owned.close()).rejects.toThrow("needs recovery");
    const path = join(runDir, "events.jsonl");
    const snapshot = await readEvents(path);
    expect(snapshot.events).toHaveLength(1);
    writeFileSync(
      path,
      Buffer.concat([
        readFileSync(path).subarray(0, snapshot.completeBytes),
        Buffer.from('{"fully":"parseable"}'),
      ]),
    );
    const next = await store();
    await next.close();
    expect((await readEvents(path)).events.map(({ event }) => event)).toEqual([
      "run.start",
      "run.resumed",
    ]);
    expect(
      readFileSync(join(runDir, "events.recovered.txt"), "utf8"),
    ).toContain('{"fully":"parseable"}');
  });
});

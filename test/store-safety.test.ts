import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canonicalJson, type JsonValue } from "../src/store/canonical-json.js";
import { eventHash } from "../src/store/event-codec.js";
import { openEventLog, readEvents } from "../src/store/events.js";
import { makeStepIdentity } from "../src/store/keys.js";
import { acquireRunLock } from "../src/store/lock.js";
import { readProcessIdentity } from "../src/store/process-identity.js";
import { createRedactor } from "../src/store/redaction.js";
import { openRunStore } from "../src/store/run-store.js";
import { runId } from "./fixtures/wp2-evidence.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wp2-safety-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const otherRunId = "20261220T223000-b123";
const idle = { actor: "system", event: "idle" } as const;
const openStore = (knownValues: string[] = []) =>
  openRunStore({
    runDir: dir,
    runId,
    launch: { stdin_closed: true },
    knownValues,
  });
const eventOptions = { runId, redactor: createRedactor([]) };
const step = {
  file: "04-ir.json",
  identity: makeStepIdentity({
    runId,
    taskId: null,
    step: "P4",
    version: 1,
    reads: {},
  }),
  decode: (value: JsonValue) => value,
};

it("takes over a lock from another boot even when PID and start ticks match", async () => {
  const owner = await readProcessIdentity(process.pid);
  expect(owner).not.toBeNull();
  const path = join(dir, "lock");
  writeFileSync(path, JSON.stringify({ ...owner, bootId: "an-earlier-boot" }));
  const lock = await acquireRunLock(dir);
  try {
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(owner);
  } finally {
    await lock.release();
  }
});

it("clears a temp file left by a crashed lock acquisition", async () => {
  const path = join(dir, "lock");
  writeFileSync(`${path}.tmp`, "unfinished lock record");
  const lock = await acquireRunLock(dir);
  try {
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(lock.owner);
  } finally {
    await lock.release();
  }
});

it.each([
  [
    "idem_key",
    makeStepIdentity({
      runId: otherRunId,
      taskId: null,
      step: "P4",
      version: 1,
      reads: {},
    }).idemKey,
  ],
  ["schema", "hg.step/2"],
  ["status", "pending"],
  ["input_sha256", "0".repeat(64)],
  ["step", "P5"],
  ["step_version", 2],
  ["task_id", "0123456789ab"],
  ["started_at", 7],
  ["finished_at", 7],
] as const)(
  "recomputes a saved step if only %s is wrong",
  async (field, replacement) => {
    const store = await openStore();
    const next = vi.fn(() => "recomputed");
    try {
      await store.runStep(step, () => "cached");
      const path = join(dir, step.file);
      const envelope = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(
        path,
        JSON.stringify({ ...envelope, [field]: replacement }),
      );
      expect(await store.runStep(step, next)).toBe("recomputed");
      expect(next).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(path, "utf8")).idem_key).toBe(
        step.identity.idemKey,
      );
      const { events } = await readEvents(join(dir, "events.jsonl"));
      expect(events.map(({ event }) => event)).toEqual([
        "run.start",
        "step.start",
        "step.done",
        "step.start",
        "step.done",
      ]);
    } finally {
      await store.close();
    }
  },
);

it("does not replay a saved output with non-canonical numeric data", async () => {
  const store = await openStore();
  try {
    await store.runStep(step, () => "cached");
    const path = join(dir, step.file);
    const envelope = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...envelope, output: 1.5 }));
    expect(await store.runStep(step, () => "recomputed")).toBe("recomputed");
  } finally {
    await store.close();
  }
});

it("redacts values newly recognized as secrets when reading an old cache hit", async () => {
  const first = await openStore();
  const secret = "formerly-unrecognized-test-token";
  await first.runStep(step, () => ({ nested: [{ token: secret }] }));
  await first.close();
  const second = await openStore([secret]);
  const fn = vi.fn(() => "rerun");
  try {
    expect(await second.runStep(step, fn)).toEqual({
      nested: [{ token: "[REDACTED]" }],
    });
    expect(fn).not.toHaveBeenCalled();
  } finally {
    await second.close();
  }
});

it.each(["run ID", "sequence"])(
  "refuses to reopen a valid hash chain with the wrong %s",
  async (field) => {
    const lock = await acquireRunLock(dir);
    try {
      const log = await openEventLog(lock, eventOptions);
      const { hash: originalHash, ...entry } = await log.append(idle);
      const changed =
        field === "run ID"
          ? { ...entry, run_id: otherRunId }
          : { ...entry, seq: 1 };
      expect(eventHash(changed)).not.toBe(originalHash);
      const path = join(dir, "events.jsonl");
      writeFileSync(
        path,
        `${canonicalJson({ ...changed, hash: eventHash(changed) })}\n`,
      );
      expect((await readEvents(path)).problem).toBeUndefined();
      await expect(openEventLog(lock, eventOptions)).rejects.toThrow(
        "different run ID or invalid sequence",
      );
    } finally {
      await lock.release();
    }
  },
);

it("rejects appending with a released lock and leaves the log unchanged", async () => {
  const lock = await acquireRunLock(dir);
  const log = await openEventLog(lock, eventOptions);
  await log.append(idle);
  const path = join(dir, "events.jsonl");
  const before = readFileSync(path);
  await lock.release();
  await expect(log.append(idle)).rejects.toThrow("released");
  expect(readFileSync(path)).toEqual(before);
});

it("rejects secrets in event identifiers before writing any bytes", async () => {
  const lock = await acquireRunLock(dir);
  const secret = "fictional-secret-identifier";
  try {
    const log = await openEventLog(lock, {
      ...eventOptions,
      redactor: createRedactor([secret]),
    });
    await log.append(idle);
    const path = join(dir, "events.jsonl");
    const before = readFileSync(path);
    await expect(log.append({ ...idle, task_id: secret })).rejects.toThrow(
      "Secret value",
    );
    expect(readFileSync(path)).toEqual(before);
  } finally {
    await lock.release();
  }
});

it("does not add a second archive copy if recovery is repeated before truncation", async () => {
  const lock = await acquireRunLock(dir);
  try {
    const log = await openEventLog(lock, eventOptions);
    await log.append(idle);
    const path = join(dir, "events.jsonl");
    const archive = join(dir, "events.recovered.txt");
    appendFileSync(path, "{torn");
    await openEventLog(lock, eventOptions);
    const once = readFileSync(archive);
    appendFileSync(path, "{torn");
    await openEventLog(lock, eventOptions);
    expect(readFileSync(archive)).toEqual(once);
  } finally {
    await lock.release();
  }
});

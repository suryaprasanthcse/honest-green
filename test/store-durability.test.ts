import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { atomicWrite } from "../src/store/atomic-write.js";
import { openEventLog } from "../src/store/events.js";
import { acquireRunLock } from "../src/store/lock.js";
import { makeStepIdentity } from "../src/store/keys.js";
import { openRunStore } from "../src/store/run-store.js";
import type { JsonValue } from "../src/store/canonical-json.js";
import { createRedactor } from "../src/store/redaction.js";
import { runId } from "./fixtures/wp2-evidence.js";

// Observe actual Node filesystem operations, not calls to a mocked durability helper.
const observed = vi.hoisted(() => ({
  calls: [] as string[],
  before: undefined as undefined | ((operation: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const observe = async <T>(operation: string, perform: () => Promise<T>) => {
    await observed.before?.(operation);
    const result = await perform();
    observed.calls.push(operation);
    return result;
  };
  return {
    ...fs,
    async open(path: string, flags: string, mode?: number) {
      const handle = await fs.open(path, flags, mode);
      return new Proxy(handle, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (
            key === "write" ||
            key === "sync" ||
            key === "truncate" ||
            key === "close"
          ) {
            return (...args: unknown[]) =>
              observe(`${key} ${basename(path)}`, () =>
                Reflect.apply(value, target, args),
              );
          }
          return value.bind(target);
        },
      });
    },
    rename: (from: string, to: string) =>
      observe(`rename ${basename(from)} -> ${basename(to)}`, () =>
        fs.rename(from, to),
      ),
    unlink: (path: string) =>
      observe(`unlink ${basename(path)}`, () => fs.unlink(path)),
  };
});

let dir: string;
let directorySync: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wp2-durability-"));
  directorySync = `sync ${basename(dir)}`;
  observed.calls.length = 0;
});
afterEach(() => {
  observed.before = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function pauseAt(operation: string) {
  const reached = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  observed.before = async (next) => {
    if (next !== operation) return;
    reached.resolve();
    await proceed.promise;
  };
  return {
    reached: reached.promise.then(() => "paused"),
    resume: proceed.resolve,
  };
}
const idle = { actor: "system", event: "idle" } as const;
const options = { runId, redactor: createRedactor([]) };

it("syncs the real temp file before rename and syncs the parent before returning", async () => {
  const path = join(dir, "artifact.json");
  writeFileSync(path, "old");
  const gate = pauseAt(directorySync);
  const writing = atomicWrite(path, Buffer.from("new"));
  try {
    expect(
      await Promise.race([gate.reached, writing.then(() => "returned")]),
    ).toBe("paused");
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(observed.calls).toEqual([
      "write artifact.json.tmp",
      "sync artifact.json.tmp",
      "close artifact.json.tmp",
      "rename artifact.json.tmp -> artifact.json",
    ]);
  } finally {
    gate.resume();
    await writing;
  }
  expect(observed.calls.at(-2)).toBe(directorySync);
});

it("syncs the new event file and its parent before append resolves, then only the file on existing appends", async () => {
  const lock = await acquireRunLock(dir);
  try {
    const log = await openEventLog(lock, options);
    observed.calls.length = 0;
    const directoryGate = pauseAt(directorySync);
    const first = log.append(idle);
    try {
      expect(
        await Promise.race([
          directoryGate.reached,
          first.then(() => "returned"),
        ]),
      ).toBe("paused");
      expect(observed.calls).toEqual([
        "write events.jsonl",
        "sync events.jsonl",
        "close events.jsonl",
      ]);
    } finally {
      directoryGate.resume();
      await first;
    }
    expect(observed.calls.at(-2)).toBe(directorySync);
    observed.calls.length = 0;
    const fileGate = pauseAt("sync events.jsonl");
    const second = log.append(idle);
    try {
      expect(
        await Promise.race([fileGate.reached, second.then(() => "returned")]),
      ).toBe("paused");
      expect(observed.calls).toEqual(["write events.jsonl"]);
    } finally {
      fileGate.resume();
      await second;
    }
    expect(observed.calls).toEqual([
      "write events.jsonl",
      "sync events.jsonl",
      "close events.jsonl",
    ]);
  } finally {
    await lock.release();
  }
});

it("durably archives a redacted torn suffix before truncating and syncing the event log", async () => {
  const lock = await acquireRunLock(dir);
  const eventPath = join(dir, "events.jsonl");
  const secret = 'fake\\key"';
  writeFileSync(eventPath, `prefix ${JSON.stringify(secret)}`);
  try {
    observed.calls.length = 0;
    const log = await openEventLog(lock, {
      ...options,
      redactor: createRedactor([secret]),
    });
    expect(log.recoveredTail).toBe(true);
    expect(observed.calls).toEqual([
      "write events.recovered.txt.tmp",
      "sync events.recovered.txt.tmp",
      "close events.recovered.txt.tmp",
      "rename events.recovered.txt.tmp -> events.recovered.txt",
      directorySync,
      `close ${basename(dir)}`,
      "truncate events.jsonl",
      "sync events.jsonl",
      "close events.jsonl",
    ]);
    expect(readFileSync(eventPath).length).toBe(0);
    expect(readFileSync(join(dir, "events.recovered.txt"), "utf8")).toContain(
      'prefix "[REDACTED]"',
    );
  } finally {
    await lock.release();
  }
});

it("commits newly created parent directory entries before publishing an artifact", async () => {
  await atomicWrite(
    join(dir, "one", "two", "artifact.json"),
    Buffer.from("payload"),
  );
  expect(
    observed.calls.filter((operation) => !operation.startsWith("close")),
  ).toEqual([
    "sync one",
    directorySync,
    "write artifact.json.tmp",
    "sync artifact.json.tmp",
    "rename artifact.json.tmp -> artifact.json",
    "sync two",
  ]);
});

it("syncs step.start before the callback and commits the step file before step.done", async () => {
  const store = await openRunStore({
    runDir: dir,
    runId,
    launch: { stdin_closed: true },
  });
  try {
    observed.calls.length = 0;
    await store.runStep(
      {
        file: "04-ir.json",
        identity: makeStepIdentity({
          runId,
          step: "P4",
          taskId: null,
          version: 1,
          reads: {},
        }),
        decode: (value: JsonValue) => value,
      },
      () => {
        observed.calls.push("callback");
        return true;
      },
    );
    expect(
      observed.calls.filter((operation) => !operation.startsWith("close")),
    ).toEqual([
      "write events.jsonl",
      "sync events.jsonl",
      "callback",
      "write 04-ir.json.tmp",
      "sync 04-ir.json.tmp",
      "rename 04-ir.json.tmp -> 04-ir.json",
      directorySync,
      "write events.jsonl",
      "sync events.jsonl",
    ]);
  } finally {
    await store.close();
  }
});

it("keeps the kernel lock until deletion of its owner record has been synced", async () => {
  const lock = await acquireRunLock(dir);
  observed.calls.length = 0;
  const gate = pauseAt(directorySync);
  const releasing = lock.release();
  try {
    expect(
      await Promise.race([gate.reached, releasing.then(() => "returned")]),
    ).toBe("paused");
    expect(observed.calls).toEqual(["unlink lock"]);
    await expect(acquireRunLock(dir)).rejects.toThrow("already locked");
  } finally {
    gate.resume();
    await releasing;
  }
  expect(observed.calls.at(-2)).toBe(directorySync);
  await (await acquireRunLock(dir)).release();
});

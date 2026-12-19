import { join } from "node:path";
import {
  atomicWrite,
  removeIfPresent,
  type WriteHooks,
} from "./atomic-write.js";
import { canonicalJson, type JsonValue } from "./canonical-json.js";
import type { EventInput, RunEvent, RunStartData } from "./event-types.js";
import { openEventLog, readEvents, type EventLog } from "./events.js";
import { renderHumanLog } from "./human-log.js";
import { runIdPattern } from "./keys.js";
import { acquireRunLock, type RunLock } from "./lock.js";
import { createRedactor } from "./redaction.js";
import { findResumableTasks, type ResumableTask } from "./resume-index.js";
import { artifactPath, clearTemps } from "./run-paths.js";
import { createStepRunner, type RunStep } from "./run-step.js";

export interface RunStoreOptions {
  runDir: string;
  runId: string;
  launch:
    | RunStartData
    | ((prior: readonly RunEvent[]) => RunStartData | Promise<RunStartData>);
  knownValues?: Iterable<string>;
  now?: () => Date;
  monotonicMs?: () => number;
  hooks?: WriteHooks;
}
export interface RunStore {
  runStep: RunStep;
  append(input: EventInput): Promise<RunEvent>;
  writeArtifact(relativePath: string, value: JsonValue): Promise<void>;
  writeRawArtifact(relativePath: string, bytes: Uint8Array): Promise<void>;
  resumableTasks(): Promise<ResumableTask[]>;
  close(): Promise<void>;
}

type StoreContext = {
  lock: RunLock;
  options: RunStoreOptions;
  log: EventLog;
  redactor: ReturnType<typeof createRedactor>;
  now: () => Date;
};

async function announce({ log, options, now }: StoreContext): Promise<void> {
  const launch =
    typeof options.launch === "function"
      ? await options.launch(log.prior)
      : options.launch;
  const last = log.prior.at(-1);
  if (last === undefined) {
    await log.append({
      event: "run.start",
      actor: "system",
      data: launch,
    });
    if (!log.recoveredTail) return;
  }
  const delta = last === undefined ? 0 : now().getTime() - Date.parse(last.ts);
  const gap = Number.isFinite(delta)
    ? Math.max(0, Math.floor(delta / 1000))
    : 0;
  await log.append({
    event: "run.resumed",
    actor: "system",
    data: { ...launch, gap_seconds: gap },
  });
}

function storeHandle(context: StoreContext): RunStore {
  const { lock, log, redactor, now, options } = context;
  const runStep = createStepRunner({ ...options, lock, log, redactor, now });
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  function track<T>(operation: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new Error("Run store is closed"));
    const result = operation();
    active.add(result);
    void result.finally(() => active.delete(result)).catch(() => undefined);
    return result;
  }
  async function close() {
    await Promise.allSettled(active);
    try {
      const snapshot = await readEvents(join(lock.runDir, "events.jsonl"));
      if (snapshot.problem || snapshot.tail.length)
        throw new Error("Event log needs recovery before rendering");
      await atomicWrite(
        join(lock.runDir, "night-shift.log"),
        Buffer.from(renderHumanLog(snapshot.events)),
      );
    } finally {
      await lock.release();
    }
  }
  return {
    append: (input) => track(() => log.append(input)),
    runStep: (key, fn) => track(() => runStep(key, fn)),
    resumableTasks: () => track(() => findResumableTasks(lock.runDir)),
    writeArtifact: (file, value) =>
      track(async () => {
        canonicalJson(value);
        await atomicWrite(
          artifactPath(lock.runDir, file),
          Buffer.from(`${canonicalJson(redactor.json(value))}\n`),
          options.hooks,
        );
      }),
    writeRawArtifact: (file, bytes) =>
      track(async () => {
        const raw = Buffer.from(bytes);
        for (const secret of options.knownValues ?? []) {
          if (!secret) continue;
          const escaped = JSON.stringify(secret).slice(1, -1);
          if (
            raw.includes(Buffer.from(secret, "utf8")) ||
            raw.includes(Buffer.from(escaped, "utf8"))
          )
            throw new Error(
              "Raw artifact contains a known secret; refusing to write",
            );
        }
        await atomicWrite(artifactPath(lock.runDir, file), raw, options.hooks);
      }),
    close() {
      closing ??= close();
      return closing;
    },
  };
}

export async function openRunStore(
  options: RunStoreOptions,
): Promise<RunStore> {
  if (!runIdPattern.test(options.runId)) throw new Error("Invalid run ID");
  const lock = await acquireRunLock(options.runDir);
  try {
    const redactor = createRedactor(options.knownValues ?? []);
    const now = options.now ?? (() => new Date());
    await removeIfPresent(join(lock.runDir, "events.recovered.txt.tmp"));
    const log = await openEventLog(lock, { ...options, redactor, now });
    const context = { lock, options, log, redactor, now };
    await announce(context);
    await clearTemps(lock.runDir);
    return storeHandle(context);
  } catch (error) {
    await lock.release();
    throw error;
  }
}

import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  atomicWrite,
  hasCode,
  syncDirectory,
  writeWithHook,
  type WriteHooks,
} from "./atomic-write.js";
import { canonicalJson, sha256 } from "./canonical-json.js";
import {
  decodeEvent,
  eventHash,
  formatIst,
  genesis,
  validLink,
} from "./event-codec.js";
import type { RawEventInput, RunEvent } from "./event-types.js";
import type { RunLock } from "./lock.js";
import type { Redactor } from "./redaction.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export interface EventSnapshot {
  events: RunEvent[];
  tail: Buffer;
  completeBytes: number;
  problem?: string;
}

async function readIfPresent(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return Buffer.alloc(0);
    throw error;
  }
}

export async function readEvents(path: string): Promise<EventSnapshot> {
  const bytes = await readIfPresent(path);
  const completeBytes = bytes.lastIndexOf(10) + 1;
  const snapshot: EventSnapshot = {
    completeBytes,
    tail: bytes.subarray(completeBytes),
    events: [],
  };
  let prev = genesis;
  for (let start = 0; start < completeBytes;) {
    const end = bytes.indexOf(10, start);
    try {
      const line = utf8.decode(bytes.subarray(start, end));
      const event = decodeEvent(line);
      if (!validLink(event, line, prev))
        snapshot.problem ??= `Invalid chain at line ${snapshot.events.length + 1}`;
      snapshot.events.push(event);
      prev = event.hash;
    } catch {
      snapshot.problem = `Invalid complete event at line ${snapshot.events.length + 1}`;
      break;
    }
    start = end + 1;
  }
  return snapshot;
}

export interface EventLogOptions {
  runId: string;
  redactor: Redactor;
  now?: () => Date;
  monotonicMs?: () => number;
  hooks?: WriteHooks;
}
export interface EventLog {
  readonly prior: readonly RunEvent[];
  readonly recoveredTail: boolean;
  append(input: RawEventInput): Promise<RunEvent>;
}

async function recoverTail(
  path: string,
  lock: RunLock,
  snapshot: EventSnapshot,
  redactor: Redactor,
): Promise<void> {
  if (!snapshot.tail.length) return;
  const archive = join(lock.runDir, "events.recovered.txt");
  const previous = await readIfPresent(archive);
  const fragment = redactor.recoveredBytes(snapshot.tail);
  const recovery = Buffer.concat([
    Buffer.from(
      `\n--- offset ${snapshot.completeBytes}, sha256 ${sha256(fragment)} ---\n`,
    ),
    fragment,
    Buffer.from("\n"),
  ]);
  if (!previous.subarray(-recovery.length).equals(recovery)) {
    await atomicWrite(archive, Buffer.concat([previous, recovery]));
  }
  const file = await open(path, "r+");
  try {
    await file.truncate(snapshot.completeBytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function appendLine(
  path: string,
  line: string,
  first: boolean,
  hooks?: WriteHooks,
): Promise<void> {
  const file = await open(path, "a", 0o600);
  try {
    await writeWithHook(file, Buffer.from(line), "event", path, hooks);
    await file.sync();
  } finally {
    await file.close();
  }
  if (first) await syncDirectory(dirname(path));
}

function createAppender(
  lock: RunLock,
  options: EventLogOptions,
  path: string,
  prior: RunEvent[],
) {
  let prev = prior.at(-1)?.hash ?? genesis;
  let seq = prior.length;
  const now = options.now ?? (() => new Date());
  const monotonic =
    options.monotonicMs ?? (() => Math.floor(process.uptime() * 1000));
  let pending = Promise.resolve<unknown>(undefined);
  async function append(input: RawEventInput): Promise<RunEvent> {
    lock.assertHeld();
    const data = options.redactor.json(input.data ?? {}) as RunEvent["data"];
    data.process_start_ticks = lock.owner.startTicks;
    const unsigned = {
      ...input,
      data,
      v: 1 as const,
      seq,
      ts: formatIst(now()),
      mono_ms: monotonic(),
      boot: lock.owner.bootId,
      pid: lock.owner.pid,
      run_id: options.runId,
      prev,
    };
    for (const field of [input.task_id, input.idem, options.runId]) {
      if (field !== undefined && options.redactor.text(field) !== field)
        throw new Error("Secret value cannot be used in an event identifier");
    }
    const event = { ...unsigned, hash: eventHash(unsigned) };
    await appendLine(
      path,
      `${canonicalJson(event)}\n`,
      seq === 0,
      options.hooks,
    );
    prev = event.hash;
    seq += 1;
    return event;
  }
  return (input: RawEventInput) => {
    const result = pending.then(() => append(input));
    pending = result;
    return result;
  };
}

export async function openEventLog(
  lock: RunLock,
  options: EventLogOptions,
): Promise<EventLog> {
  lock.assertHeld();
  const path = join(lock.runDir, "events.jsonl");
  const snapshot = await readEvents(path);
  if (snapshot.problem) throw new Error(snapshot.problem);
  if (
    snapshot.events.some(
      (event, index) => event.run_id !== options.runId || event.seq !== index,
    )
  ) {
    throw new Error(
      "Cannot resume an event log with a different run ID or invalid sequence",
    );
  }
  await recoverTail(path, lock, snapshot, options.redactor);
  return {
    prior: snapshot.events,
    recoveredTail: snapshot.tail.length > 0,
    append: createAppender(lock, options, path, snapshot.events),
  };
}

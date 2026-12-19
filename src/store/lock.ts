import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  atomicWrite,
  ensureDirectory,
  hasCode,
  removeIfPresent,
  syncDirectory,
} from "./atomic-write.js";
import {
  isProcessIdentity,
  readProcessIdentity,
  type ProcessIdentity,
} from "./process-identity.js";

export interface RunLock {
  readonly runDir: string;
  readonly owner: ProcessIdentity;
  assertHeld(): void;
  release(): Promise<void>;
}

const busy = "Run is already locked";
const unsupported =
  "Run lock requires a working Linux abstract Unix socket; refusing to start";

async function bind(name: string): Promise<Server> {
  if (process.platform !== "linux") throw new Error(unsupported);
  const server = createServer((connection) => connection.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(`\0${name}`, resolve);
    });
  } catch (error) {
    if (hasCode(error, "EADDRINUSE")) throw new Error(busy, { cause: error });
    throw new Error(unsupported, { cause: error });
  }
  return server;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
}

async function readOwner(path: string): Promise<ProcessIdentity | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isProcessIdentity(value))
      throw new Error("Invalid lock record; cannot determine ownership");
    return value;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

async function claim(path: string): Promise<ProcessIdentity> {
  const previous = await readOwner(path);
  const owner = await readProcessIdentity(process.pid);
  if (owner === null)
    throw new Error("Cannot determine current process identity");
  if (previous && previous.host !== owner.host)
    throw new Error("Run lock belongs to another host; refusing takeover");
  if (
    previous?.bootId === owner.bootId &&
    (await readProcessIdentity(previous.pid))?.startTicks ===
      previous.startTicks
  ) {
    throw new Error(busy);
  }
  await removeIfPresent(`${path}.tmp`);
  await atomicWrite(path, Buffer.from(JSON.stringify(owner)));
  return owner;
}

function heldLock(
  runDir: string,
  path: string,
  owner: ProcessIdentity,
  server: Server,
): RunLock {
  let released: Promise<void> | undefined;
  async function release() {
    try {
      await removeIfPresent(path);
      await syncDirectory(runDir);
    } finally {
      await close(server);
    }
  }
  return {
    runDir,
    owner,
    assertHeld() {
      if (released) throw new Error("Run lock was released");
    },
    release() {
      released ??= release();
      return released;
    },
  };
}

export async function acquireRunLock(runDir: string): Promise<RunLock> {
  await ensureDirectory(runDir);
  const dir = await realpath(runDir);
  const { dev, ino } = await stat(dir, { bigint: true });
  const server = await bind(`honest-green.wp2.${dev}.${ino}`);
  const path = join(dir, "lock");
  try {
    return heldLock(dir, path, await claim(path), server);
  } catch (error) {
    await close(server);
    throw error;
  }
}

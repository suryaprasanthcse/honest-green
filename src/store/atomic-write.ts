import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface WriteHooks {
  afterPrefix?: (kind: "atomic" | "event", path: string) => Promise<void>;
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function ensureDirectory(path: string): Promise<void> {
  path = resolve(path);
  const firstCreated = await mkdir(path, { recursive: true, mode: 0o700 });
  if (firstCreated === undefined) return;
  const boundary = dirname(firstCreated);
  for (let current = path; current !== boundary; current = dirname(current)) {
    await syncDirectory(dirname(current));
  }
}

export async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function writeAll(file: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await file.write(
      bytes,
      offset,
      bytes.length - offset,
    );
    if (bytesWritten === 0) throw new Error("Write made no progress");
    offset += bytesWritten;
  }
}

export async function writeWithHook(
  file: FileHandle,
  bytes: Uint8Array,
  kind: "atomic" | "event",
  path: string,
  hooks?: WriteHooks,
): Promise<void> {
  if (!hooks?.afterPrefix || bytes.length < 2) {
    await writeAll(file, bytes);
    return;
  }
  const midpoint = Math.floor(bytes.length / 2);
  await writeAll(file, bytes.subarray(0, midpoint));
  await hooks.afterPrefix(kind, path);
  await writeAll(file, bytes.subarray(midpoint));
}

export async function atomicWrite(
  path: string,
  bytes: Uint8Array,
  hooks?: WriteHooks,
): Promise<void> {
  const parent = dirname(path);
  await ensureDirectory(parent);
  const temporary = `${path}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await writeWithHook(file, bytes, "atomic", temporary, hooks);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(parent);
  } catch (error) {
    await removeIfPresent(temporary);
    throw error;
  }
}

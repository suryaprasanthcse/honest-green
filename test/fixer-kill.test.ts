import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { stopOrphan } from "../src/fixer/process.js";
import {
  isProcessIdentity,
  readProcessIdentity,
} from "../src/store/process-identity.js";

it("a parent killed immediately before prompt sends only EOF; restart reaps the recorded group", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wp4-kill-"));
  const child = fork(
    fileURLToPath(new URL("./fixtures/wp4-child.mjs", import.meta.url)),
    [dir],
    {
      execArgv: ["--disable-warning=ExperimentalWarning"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const done = once(child, "exit");
  try {
    const identity = await Promise.race([
      once(child, "message").then(([value]: unknown[]) => value),
      done.then(() => {
        throw new Error("Fixture exited before launch record");
      }),
    ]);
    if (!isProcessIdentity(identity))
      throw new Error("Fixture did not send a process identity");
    child.kill("SIGKILL");
    expect(await done).toEqual([null, "SIGKILL"]);
    await expect
      .poll(async () => readFile(join(dir, "work"), "utf8").catch(() => null))
      .toBe("EOF");
    expect(await stopOrphan({ ...identity, startTicks: "0" })).toBe(
      "different",
    );
    expect(await readProcessIdentity(identity.pid)).not.toBeNull();
    expect(await stopOrphan(identity)).toBe("stopped");
    expect(await readProcessIdentity(identity.pid)).toBeNull();
  } finally {
    child.kill("SIGKILL");
    await done;
    const saved = await readFile(join(dir, "process.json"), "utf8").catch(
      () => null,
    );
    if (saved) await stopOrphan(JSON.parse(saved));
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);

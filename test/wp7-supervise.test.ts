import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

const scriptUrl = new URL("../scripts/supervise.sh", import.meta.url);
vi.setConfig({ testTimeout: 60_000 });
const standIn = new URL("./fixtures/wp7-supervise.mjs", import.meta.url);

async function supervise(
  test: (
    probe: (line: string) => void,
    line: (text: string) => Promise<void>,
    exit: Promise<unknown[]>,
    backoff: () => Promise<void>,
  ) => Promise<void>,
  code: number,
  fast = false,
  cleanupMs = 60_000,
) {
  const root = await mkdtemp(join(tmpdir(), "wp7-supervise-"));
  try {
    const script = join(root, "scripts", "supervise.sh");
    const node = join(root, ".nvm/versions/node/current/bin/node");
    await Promise.all([
      mkdir(dirname(script)),
      mkdir(join(root, "dist")),
      mkdir(dirname(node), { recursive: true }),
    ]);
    await symlink(process.execPath, node);
    const source = await readFile(scriptUrl, "utf8");
    const copiedScript = fast
      ? source.replace("waits=(5 10 20 40 60)", "waits=(0.01 10 20 40 60)")
      : source.replace("waits=(5 10 20 40 60)", "waits=(300 300 300 300 300)");
    expect(copiedScript).not.toBe(source);
    expect(copiedScript).toContain(
      fast ? "waits=(0.01 10 20 40 60)" : "waits=(300 300 300 300 300)",
    );
    await writeFile(script, copiedScript);
    await writeFile(join(root, "dist", "cli.js"), await readFile(standIn));
    const child = spawn("/bin/bash", [script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: root, PATH: "/usr/bin:/bin", STAND_IN_CODE: String(code) },
    });
    const exit = once(child, "close");
    let output = "";
    const listeners = new Set<() => void>();
    child.stdout?.on("data", (data: Buffer) => {
      output += data.toString();
      for (const notify of listeners) notify();
    });
    const line = (text: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(notify);
          reject(new Error(`Missing ${text}; got ${output}`));
        }, 15_000);
        function notify() {
          if (!output.split("\n").includes(text)) return;
          clearTimeout(timer);
          listeners.delete(notify);
          resolve();
        }
        listeners.add(notify);
        notify();
      });
    const send = (request: string) => {
      if (request === "kill-child") {
        const pid = Number(output.match(/child (\d+)/u)?.[1]);
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, "SIGKILL");
      } else child.kill(request as NodeJS.Signals);
    };
    const children = async () =>
      (
        await readFile(
          `/proc/${child.pid}/task/${child.pid}/children`,
          "utf8",
        ).catch(() => "")
      )
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
    const backoff = async () => {
      const end = performance.now() + 15_000;
      while (performance.now() < end) {
        for (const pid of await children()) {
          const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(
            () => "",
          );
          if (cmd.startsWith("/usr/bin/sleep\0")) return;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error("Supervisor never entered restart backoff");
    };
    const squash = (pid: number) => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* Process already reaped. */
      }
    };
    const cleanup = async () => {
      const pids = await children();
      if (child.pid) squash(-child.pid);
      for (const pid of pids) squash(Number(pid));
    };
    const deadline = setTimeout(() => void cleanup(), cleanupMs);
    try {
      await test(send, line, exit, backoff);
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) await cleanup();
      await exit;
    }
    expect(output.match(/^run$/gmu)).toHaveLength(1);
    expect(output.includes("resume\n")).toBe(fast);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it.each([
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGTERM", 1],
] as const)(
  "%s forwards a second signal, does not restart, and preserves child exit %i",
  async (signal, code) =>
    supervise(async (send, line, exit) => {
      await line("run");
      send(signal);
      await line(signal);
      send("SIGTERM");
      expect(await exit).toEqual([code, null]);
    }, code),
);

it("interrupts restart backoff and returns the last child's code", async () => {
  await supervise(
    async (send, line, exit, backoff) => {
      await line("run");
      send("kill-child");
      await backoff();
      send("SIGINT");
      expect(await exit).toEqual([137, null]);
    },
    1,
    false,
    20_000,
  );
});

it("restarts a child killed externally if no supervisor stop was requested", async () => {
  await supervise(
    async (send, line, exit) => {
      await line("run");
      send("kill-child");
      await line("resume");
      expect(await exit).toEqual([0, null]);
    },
    1,
    true,
  );
});

import { fork } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixture = fileURLToPath(
  new URL("./fixtures/wp2-child.mjs", import.meta.url),
);
const run = (dir: string, point: string) => {
  const child = fork(fixture, [dir, point], {
    execPath: process.execPath,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr?.on("data", (chunk) => {
    errors += String(chunk);
  });
  child.once("error", (error) => {
    errors += error.message;
  });
  const deadline = setTimeout(() => {
    errors += "Child missed its test deadline";
    child.kill("SIGKILL");
  }, 4_000);
  deadline.unref();
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    errors: string;
  }>((resolve) =>
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      resolve({ code, signal, errors });
    }),
  );
  const ready = Promise.race([
    new Promise<void>((resolve) =>
      child.once("message", (message) => {
        if (message === "ready") resolve();
      }),
    ),
    exited.then(({ errors }) => {
      throw new Error(`Child exited prematurely: ${errors}`);
    }),
  ]);
  void ready.catch(() => undefined);
  return { child, exited, ready };
};

function withRun(
  test: (
    dir: string,
    launch: (point: string) => ReturnType<typeof run>,
  ) => Promise<void>,
) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp2-kill-"));
    const children: ReturnType<typeof run>[] = [];
    try {
      await test(dir, (point) => {
        const result = run(dir, point);
        children.push(result);
        return result;
      });
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
      await Promise.all(children.map(({ exited }) => exited));
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("durability with a real SIGKILL", () => {
  it.each(["between", "step", "event"])(
    "resumes after a kill %s",
    async (point) => {
      await withRun(async (dir, launch) => {
        const original = launch(point);
        await original.ready;
        const eventsPath = join(dir, "events.jsonl");
        const stepPath = join(dir, "05-prompt.json");
        const before = readFileSync(eventsPath, "utf8");
        if (point === "step") {
          expect(readFileSync(`${stepPath}.tmp`, "utf8")).not.toBe("");
          expect(existsSync(stepPath)).toBe(false);
        }
        if (point === "event") {
          expect(before.endsWith("\n")).toBe(false);
          expect(JSON.parse(readFileSync(stepPath, "utf8")).status).toBe(
            "done",
          );
        }
        expect(original.child.kill("SIGKILL")).toBe(true);
        expect((await original.exited).signal).toBe("SIGKILL");
        expect(await launch("resume").exited).toMatchObject({
          code: 0,
          signal: null,
          errors: "",
        });
        expect(readFileSync(join(dir, "invocations"), "utf8")).toBe(
          point === "step" ? "P4\nP5\nP5\n" : "P4\nP5\n",
        );
        expect(existsSync(`${stepPath}.tmp`)).toBe(false);
        const { readEvents } = await import("../src/store/events.js");
        const snapshot = await readEvents(eventsPath);
        expect(snapshot.problem).toBeUndefined();
        expect(snapshot.tail.length).toBe(0);
        expect(
          snapshot.events.filter(({ event }) => event === "run.resumed"),
        ).toHaveLength(1);
        expect(
          snapshot.events.filter(
            ({ event, step }) => event === "step.done" && step === "P4",
          ),
        ).toHaveLength(1);
        expect(
          snapshot.events.filter(
            ({ event, step }) => event === "step.reused" && step === "P5",
          ),
        ).toHaveLength(point === "event" ? 1 : 0);
        if (point === "event")
          expect(
            readFileSync(join(dir, "events.recovered.txt"), "utf8"),
          ).toContain(before.slice(before.lastIndexOf("\n") + 1));
      })();
    },
    10_000,
  );

  it(
    "admits exactly one contender for a stale lock with a reused live PID",
    withRun(async (dir, launch) => {
      writeFileSync(
        join(dir, "lock"),
        JSON.stringify({
          host: hostname(),
          pid: process.pid,
          bootId: readFileSync(
            "/proc/sys/kernel/random/boot_id",
            "utf8",
          ).trim(),
          startTicks: "0",
        }),
      );
      const children = [launch("lock"), launch("lock")];
      const outcomes = await Promise.all(
        children.map((result) =>
          result.ready.then(
            () => "owner",
            async () => {
              const { code, errors } = await result.exited;
              expect(code).not.toBe(0);
              expect(errors).toContain("Run is already locked");
              return "blocked";
            },
          ),
        ),
      );
      expect(outcomes.sort()).toEqual(["blocked", "owner"]);
      for (const result of children) result.child.kill("SIGKILL");
      await Promise.all(children.map(({ exited }) => exited));
      expect((await launch("resume").exited).code).toBe(0);
    }),
    10_000,
  );
});

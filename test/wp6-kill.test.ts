import { fork } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readEvents } from "../src/store/events.js";
import { h09Policy } from "../src/gatekeeper/fuzz.js";

const childPath = fileURLToPath(
  new URL("./fixtures/wp6-child.mjs", import.meta.url),
);
const service = new URL("./fixtures/wp6-gh.mjs", import.meta.url);
const h09 = fileURLToPath(new URL("./fixtures/evidence/H09/", import.meta.url));
const { taskId } = h09Policy;
function launch(root: string) {
  return new Promise<{
    code: number | null;
    signal: string | null;
    stderr: string;
  }>((resolve, reject) => {
    const child = fork(childPath, [root], {
      execPath: process.execPath,
      execArgv: ["--disable-warning=ExperimentalWarning"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

describe("WP6 kill recovery", () => {
  it.each(["create", "merge", "stale-after-merge"])(
    "reconciles a durable remote %s before it can issue another mutation",
    async (action) => {
      const root = await mkdtemp(join(tmpdir(), "wp6-kill-"));
      const task = join(root, "tasks", taskId);
      try {
        await mkdir(task, { recursive: true });
        await cp(h09, task, { recursive: true });
        const intakeDir = join(root, "01-intake");
        await mkdir(intakeDir, { recursive: true });
        for (const [source, target] of [
          ["issues-p1.json", "page-001.json"],
          ["profiles.json", "profile.json"],
          ["analyses.json", "analysis.json"],
          ["branches.json", "branches.json"],
        ])
          await cp(
            new URL(`sonar/${source}`, new URL("./fixtures/", import.meta.url)),
            join(intakeDir, target),
          );
        await mkdir(join(root, "objects.git", "objects"), { recursive: true });
        const script = `#!${process.execPath}\nimport ${JSON.stringify(service.href)};\n`;
        await writeFile(join(root, "gh"), script, { mode: 0o700 });
        await writeFile(join(root, "git"), script, { mode: 0o700 });
        const state = join(root, "github.json");
        const point = action === "stale-after-merge" ? "merge" : action;
        await writeFile(
          state,
          JSON.stringify({
            kill: point,
            creates: 0,
            merges: 0,
            pushes: 0,
            calls: [],
          }),
        );
        const killed = await launch(root);
        expect(killed, killed.stderr).toMatchObject({ signal: "SIGKILL" });
        const prior = JSON.parse(await readFile(state, "utf8"));
        expect(prior.calls.at(-1)).toBe(point);
        const pending = action === "create" ? "09-pr" : "12-merge";
        const names = await readdir(task);
        expect(names).toContain(`${pending}.intent.json`);
        expect(names).not.toContain(`${pending}.json`);
        if (action === "stale-after-merge")
          await writeFile(join(task, "10-sonar.json"), "{}");
        const resumed = await launch(root);
        if (action === "stale-after-merge") {
          expect(resumed.code).toBe(1);
          const fresh = JSON.parse(await readFile(state, "utf8"));
          expect(fresh.calls.slice(prior.calls.length)).toEqual([
            "view",
            "commit",
          ]);
          expect(fresh.merges).toBe(1);
          const recovery = JSON.parse(
            await readFile(join(task, "12-merge.json"), "utf8"),
          );
          expect(recovery.output).toMatchObject({
            merged: true,
            recovered: true,
          });
          return;
        }
        expect(resumed).toMatchObject({ code: 0, signal: null, stderr: "" });
        const finished = JSON.parse(await readFile(state, "utf8"));
        expect(finished).toMatchObject({ creates: 1, merges: 1, pushes: 1 });
        expect(finished.calls[prior.calls.length]).toBe(
          action === "create" ? "list" : "view",
        );
        const { events } = await readEvents(join(root, "events.jsonl"));
        const merge = events.filter(
          (event) =>
            event.event === "merge.done" || event.event === "merge.recovered",
        );
        expect(merge).toHaveLength(1);
        expect(merge[0]?.event).toBe(
          action === "create" ? "merge.done" : "merge.recovered",
        );
        expect(
          events.filter((event) => event.event === "task.verdict"),
        ).toHaveLength(1);
        const keys = events
          .filter((event) => event.event === "step.done")
          .map((event) => event.idem);
        expect(new Set(keys).size).toBe(keys.length);
        expect(
          events.filter((event) => event.event === "run.resumed"),
        ).toHaveLength(1);
        expect(await readFile(join(task, "07-patch.diff"))).toEqual(
          await readFile(join(h09, "07-patch.diff")),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

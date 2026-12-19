import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { nightCommand } from "../src/workflow/command.js";
import { history } from "../src/workflow/history.js";
import { findPlan, planDir, safeConfig } from "../src/workflow/plan.js";
import { openRunStore } from "../src/store/run-store.js";
import { plugCommand } from "../src/workflow/plug.js";
import * as run from "../src/workflow/run.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock(import("node:child_process"), async (original) => ({
  ...(await original()),
  spawn,
}));
afterEach(() => vi.restoreAllMocks());

it("pins and announces a night, then resumes the pinned plan and cleans up signal handlers", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-command-"));
  const file = join(root, "night.json");
  const config = {
    fork: "test-owner/arrow",
    "project-key": "test-owner_arrow",
    "runs-root": join(root, "runs"),
    clone: join(root, "clone"),
    "work-root": join(root, "work"),
    "sandbox-root": join(root, "sandbox"),
    "tirion-home": join(root, "tirion"),
    python38: "/py38",
    python313: "/py313",
  };
  const lines: string[] = [];
  const out = (line: string) => lines.push(line);
  const fields = new Map<string, unknown>();
  for (const key of ["roles.build", "roles.utility", "routing.enabled"]) {
    fields.set(
      key,
      JSON.parse(
        await readFile(
          new URL(`./fixtures/tirion/config-show/${key}.json`, import.meta.url),
          "utf8",
        ),
      ).data.value,
    );
  }
  try {
    await Promise.all([
      mkdir(config.clone),
      mkdir(config["tirion-home"]),
      writeFile(file, JSON.stringify(config)),
    ]);
    const args = [
      "--config",
      file,
      "--mode",
      "watch",
      "--hours",
      "1",
      "--max-tasks",
      "1",
      "--left-5h",
      "10",
      "--left-week",
      "20",
      "--confirm-no-credits",
    ];
    const probe = vi
      .spyOn(run, "runNight")
      .mockImplementation(async (plan, launch) => {
        expect(plan.config).toEqual(config);
        expect(launch.signal.aborted).toBe(false);
        process.emit("SIGTERM", "SIGTERM");
        expect(launch.signal.reason).toBe("SIGTERM");
        // A second signal exits immediately rather than restarting graceful shutdown.
        const exit = vi.spyOn(process, "exit").mockImplementation(() => {
          throw new Error("fixture exit");
        });
        try {
          expect(() => process.emit("SIGINT", "SIGINT")).toThrow(
            "fixture exit",
          );
          expect(exit).toHaveBeenCalledExactlyOnceWith(130);
        } finally {
          exit.mockRestore();
        }
      });
    const before = process.listenerCount("SIGTERM");
    expect(
      await nightCommand("run", args, out, {
        taskServices: {
          fixer: {
            program: process.execPath,
            identity: async () => ({
              name: "Fixture",
              email: "fixture@example.invalid",
            }),
            configCommand: async (options) =>
              JSON.stringify({
                data: { field: options[2], value: fields.get(options[2]!) },
              }),
          },
        },
      }),
    ).toBe(0);
    const plan = await findPlan({ root: config["runs-root"] });
    expect(lines).toEqual([
      `nightshift run: ${planDir(plan)}`,
      `Morning report failed; repeat: nightshift report ${plan.id} --runs-root '${config["runs-root"]}'`,
      `nightshift finished: ${plan.id}`,
    ]);
    expect(plan).toMatchObject({
      mode: "watch",
      durationMs: 3_600_000,
      fiveHour: 1000,
      weekly: 2000,
    });
    lines.length = 0;
    probe.mockRejectedValueOnce(new Error("private fixture reason"));
    expect(
      await nightCommand(
        "resume",
        [plan.id, "--config", file, "--restart-source", "supervise.sh"],
        out,
      ),
    ).toBe(1);
    expect(probe.mock.calls[1]).toMatchObject([
      plan,
      { source: "supervise.sh" },
      {},
    ]);
    expect(lines.join("\n")).not.toContain("private fixture reason");
    expect(process.listenerCount("SIGTERM")).toBe(before);
    expect(await history(planDir(plan))).toEqual([]);
    await expect(findPlan({ root: join(root, "missing") })).rejects.toThrow(
      "found 0",
    );
    const alias = join(root, "alias");
    await symlink(config["work-root"], alias);
    await expect(safeConfig({ ...config, "work-root": alias })).rejects.toThrow(
      "symlink",
    );
    await expect(
      safeConfig({ ...config, "sandbox-root": join(config.clone, "nested") }),
    ).rejects.toThrow("separate");
    await expect(safeConfig({ ...config, from: config.clone })).rejects.toThrow(
      "separate",
    );
    await expect(
      safeConfig({ ...config, "work-root": process.cwd() }),
    ).rejects.toThrow("agent checkout");
    await mkdir(join(config["runs-root"], "20261220T223000-aabc"));
    expect(await findPlan({ root: config["runs-root"] })).toEqual(plan);
    await writeFile(
      join(planDir(plan), "night-plan.json"),
      JSON.stringify({
        ...plan,
        config: { ...plan.config, "runs-root": root },
      }),
    );
    await expect(findPlan({ root: config["runs-root"] })).rejects.toThrow(
      "moved from its pinned root",
    );
    await writeFile(
      join(planDir(plan), "night-plan.json"),
      JSON.stringify({ ...plan, fiveHour: -1 }),
    );
    await expect(findPlan({ root: config["runs-root"] })).rejects.toThrow(
      "incompatible",
    );
    await writeFile(
      join(planDir(plan), "night-plan.json"),
      JSON.stringify(plan),
    );
    probe.mockImplementationOnce(async () => {
      const store = await openRunStore({
        runDir: planDir(plan),
        runId: plan.id,
        launch: { stdin_closed: true },
      });
      try {
        await store.append({
          actor: "system",
          event: "run.end",
          data: { main_end_sha: "a".repeat(40) },
        });
      } finally {
        await store.close();
      }
    });
    lines.length = 0;
    expect(await nightCommand("resume", [plan.id, "--config", file], out)).toBe(
      0,
    );
    expect(lines.at(-2)).toBe(`Morning report: ${planDir(plan)}/report.md`);
    expect(
      await readFile(join(planDir(plan), "report.md"), "utf8"),
    ).not.toMatch(/run not finished/iu);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("runs only the selected simulated plug case, reports child failures, and rejects invalid selections", async () => {
  const lines: string[] = [];
  const out = (line: string) => lines.push(line);
  for (const args of [[], ["--at"], ["--at", "KP2"], ["--all", "extra"]])
    expect(await plugCommand(args, out)).toBe(2);
  expect(spawn).not.toHaveBeenCalled();
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    queueMicrotask(() =>
      child.emit("error", new Error("fixture spawn failed")),
    );
    return child;
  });
  expect(await plugCommand(["--at", "KP4"], out)).toBe(1);
  expect(lines.at(-1)).toBe("SIMULATED KP4: FAIL");
  expect(spawn).toHaveBeenCalledExactlyOnceWith(
    process.execPath,
    [expect.stringMatching(/wp7-plug\.mjs$/u), "KP4"],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  spawn.mockClear();
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 1));
    return child;
  });
  expect(await plugCommand(["--all"], out)).toBe(1);
  expect(spawn.mock.calls.map(([, args]) => args[1])).toEqual([
    "KP1",
    "KP4",
    "KP5",
  ]);
});

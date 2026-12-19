import {
  cpSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dispatch } from "../src/cli.js";
import { vi } from "vitest";

const fixture = join(process.cwd(), "test/fixtures/sonar");
function copySaved(root: string): string {
  const input = join(root, "saved");
  mkdirSync(input);
  for (const [target, source] of Object.entries({
    "page-001.json": "issues-small-p1.json",
    "page-002.json": "issues-small-p2.json",
    "profile.json": "profiles.json",
    "analysis.json": "analyses.json",
    "branches.json": "branches.json",
  }))
    copyFileSync(join(fixture, source), join(input, target));
  return input;
}
const identity = {
  fork: "suryaprasanthcse/arrow",
  projectKey: "suryaprasanthcse_arrow",
  runId: "20261220T001000-a111",
};
function setup() {
  const root = mkdtempSync(join(tmpdir(), "picker-regression-"));
  dirs.push(root);
  return {
    root,
    options: {
      ...identity,
      runDir: join(root, "run"),
      from: copySaved(root),
      stdinClosed: false,
    },
  };
}
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { intake } from "../src/picker/intake.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("offline intake", () => {
  it("copies the public fixture layout and emits byte-identical outputs on repeat", async () => {
    const root = mkdtempSync(join(tmpdir(), "picker-offline-"));
    dirs.push(root);
    const input = copySaved(root);
    const options = {
      fork: "suryaprasanthcse/arrow",
      projectKey: "suryaprasanthcse_arrow",
      from: input,
      stdinClosed: true,
    };
    const first = await intake({
      ...options,
      runId: "20261220T001000-a111",
      runDir: join(root, "runs/a"),
    });
    await intake({
      ...options,
      runId: "20261220T001001-a222",
      runDir: join(root, "runs/b"),
    });
    expect(first.total).toBe(167);
    expect(first.queue).toHaveLength(54);
    expect(first.rejected).toHaveLength(113);
    expect(readFileSync(join(root, "runs/a/03-queue.json"))).toEqual(
      readFileSync(join(root, "runs/b/03-queue.json")),
    );
    expect(readFileSync(join(root, "runs/a/03-rejected.jsonl"))).toEqual(
      readFileSync(join(root, "runs/b/03-rejected.jsonl")),
    );
    expect(readFileSync(join(root, "runs/a/01-intake/page-001.json"))).toEqual(
      readFileSync(join(input, "page-001.json")),
    );
    expect(
      createHash("sha256")
        .update(readFileSync(join(root, "runs/a/03-queue.json")))
        .digest("hex"),
    ).toBe("174a5e725cbd72864b03d90a7bfcca9bfc43ba1318b71cd8c40b61e0baf84baa");
  });

  it("records open stdin and does not claim the saved master is currently on the fork", async () => {
    const { options } = setup();
    await intake(options);
    const start = JSON.parse(
      readFileSync(join(options.runDir, "events.jsonl"), "utf8").split(
        "\n",
      )[0]!,
    );
    expect(start.data.stdin_closed).toBe(false);
    expect(start.data).not.toHaveProperty("main_start_sha");
  });

  it("measures fd 0 in the launched command, not from its arguments", () => {
    const cli = new URL("../src/cli.ts", import.meta.url).href;
    for (const mode of ["pipe", "null", "closed"] as const) {
      const { options } = setup();
      const args = [
        "intake",
        "--fork",
        identity.fork,
        "--project-key",
        identity.projectKey,
        "--run-dir",
        options.runDir,
        "--from",
        options.from,
      ];
      const child = spawnSync(
        process.execPath,
        [
          "--experimental-transform-types",
          "--input-type=module",
          "-e",
          `
        import { registerHooks } from 'node:module';
        import { closeSync } from 'node:fs';
        registerHooks({ resolve(specifier, context, next) {
          return next(specifier.startsWith('.') && specifier.endsWith('.js') ? specifier.replace(/\\.js$/, '.ts') : specifier, context);
        }});
        const { dispatch } = await import(${JSON.stringify(cli)});
        if (${JSON.stringify(mode)} === 'closed') closeSync(0);
        process.exitCode = await dispatch(${JSON.stringify(args)});
      `,
        ],
        {
          stdio: [mode === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
          encoding: "utf8",
          timeout: 4000,
        },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr + child.stdout).toBe(0);
      const start = JSON.parse(
        readFileSync(join(options.runDir, "events.jsonl"), "utf8").split(
          "\n",
        )[0]!,
      );
      expect(start.data.stdin_closed, mode).toBe(mode !== "pipe");
    }
  });

  it("does not redeal or overwrite a completed P3 on restart", async () => {
    const { options } = setup();
    const first = await intake(options);
    const queueFile = join(options.runDir, "03-queue.json");
    const bytes = readFileSync(queueFile);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("changed remote"));
    const again = await intake({
      ...identity,
      runDir: options.runDir,
      stdinClosed: false,
      fetch: fetcher,
      earlierVerdicts: [
        { issue_key: first.queue[0]!.issue_key, verdict: "MERGED" },
      ],
    });
    expect(again.queue).toEqual(first.queue);
    expect(fetcher).not.toHaveBeenCalled();
    expect(readFileSync(queueFile)).toEqual(bytes);
  });

  it("records rule, file, and line for every rejection", async () => {
    const { options } = setup();
    const result = await intake(options);
    const byKey = new Map(
      result.issues.map((issue) => [issue.issue_key, issue]),
    );
    const records = readFileSync(
      join(options.runDir, "03-rejected.jsonl"),
      "utf8",
    )
      .trimEnd()
      .split("\n");
    expect(records).toHaveLength(113);
    for (const line of records) {
      const item = JSON.parse(line);
      const { rule, file, line: sourceLine } = byKey.get(item.issue_key)!;
      expect(item).toMatchObject({ rule, file, line: sourceLine });
    }
  });

  it("refuses the old flat fixture layout", async () => {
    const { root, options } = setup();
    const from = join(root, "flat");
    cpSync(fixture, from, { recursive: true });
    await expect(intake({ ...options, from })).rejects.toThrow(
      "No saved issue pages",
    );
  });

  it("loads the local .env so raw evidence containing a known secret is refused", async () => {
    const { root, options } = setup();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("SONAR_TOKEN", undefined);
    writeFileSync(join(root, ".env"), "SONAR_TOKEN=fixture-secret-xyz\n");
    const page = join(options.from, "page-001.json");
    const raw = JSON.parse(readFileSync(page, "utf8"));
    raw.extra = "fixture-secret-xyz";
    writeFileSync(page, JSON.stringify(raw));
    const lines: string[] = [];
    try {
      expect(
        await dispatch(
          [
            "intake",
            "--fork",
            identity.fork,
            "--project-key",
            identity.projectKey,
            "--run-dir",
            options.runDir,
            "--from",
            options.from,
          ],
          (line) => lines.push(line),
        ),
      ).toBe(1);
      expect(lines.join("\n")).toContain(
        "Raw artifact contains a known secret",
      );
      expect(lines.join("\n")).not.toContain("fixture-secret-xyz");
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

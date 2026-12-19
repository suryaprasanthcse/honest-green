import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  configShow,
  findTirion,
  gitIdentity,
} from "../src/fixer/local-options.js";
import { loadBounded, loadBytes } from "../src/fixer/files.js";
import { fixOneCommand } from "../src/fixer/fix-one.js";
import { runTirion } from "../src/fixer/process.js";
import { validateHome } from "../src/fixer/provider.js";

async function temporary(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "wp4-boundary-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
it("reads only a small regular result file and never follows a link", async () => {
  await temporary(async (dir) => {
    expect(await loadBounded(join(dir, "missing", "result"), 4)).toBeNull();
    expect(await loadBounded(join(dir, "missing"), 4)).toBeNull();
    await writeFile(join(dir, "result"), "1234");
    expect((await loadBounded(join(dir, "result"), 4))?.toString()).toBe(
      "1234",
    );
    await expect(loadBounded(join(dir, "result"), 3)).rejects.toThrow(
      "Invalid Tirion result artifact",
    );
    await mkdir(join(dir, "folder"));
    await expect(loadBounded(join(dir, "folder"), 4)).rejects.toThrow(
      "Invalid Tirion result artifact",
    );
    await symlink(join(dir, "result"), join(dir, "unsafe"));
    await expect(loadBounded(join(dir, "unsafe"), 4)).rejects.toMatchObject({
      code: "ELOOP",
    });
    await symlink(dir, join(dir, "other"));
    await expect(loadBounded(join(dir, "other", "result"), 4)).rejects.toThrow(
      "Unsafe Tirion result directory",
    );
    await expect(loadBytes(join(dir, "folder"))).rejects.toMatchObject({
      code: "EISDIR",
    });
  });
});
it("resolves only absolute executables and gives configuration probes EOF", async () => {
  await temporary(async (dir) => {
    await expect(findTirion(`relative:${dir}`)).rejects.toThrow(/not found/);
    await writeFile(join(dir, "tirion"), "not executable");
    await expect(findTirion(dir)).rejects.toThrow(/not found/);
    await rm(join(dir, "tirion"));
    await symlink(process.execPath, join(dir, "tirion"));
    expect(await findTirion(dir)).toBe(process.execPath);
    const code =
      'let stdin=""; for await (const b of process.stdin) stdin+=b; process.stdout.write(JSON.stringify({ stdin, env:process.env }));';
    const output = await configShow(
      process.execPath,
      ["--input-type=module", "-e", code],
      dir,
      { NO_COLOR: "1" },
    );
    expect(JSON.parse(output)).toEqual({ stdin: "", env: { NO_COLOR: "1" } });
    await expect(
      configShow(process.execPath, ["-e", "process.exit(2)"], dir, {}),
    ).rejects.toThrow(/probe failed/);
    await expect(configShow(join(dir, "missing"), [], dir, {})).rejects.toThrow(
      /probe failed/,
    );
    await expect(
      configShow(
        process.execPath,
        ["-e", "process.stdout.write(Buffer.alloc(70000))"],
        dir,
        {},
      ),
    ).rejects.toThrow(/probe failed/);
  });
});
it("pins only a valid Git identity, and does not echo failing config lookups", async () => {
  const args: string[][] = [];
  expect(
    await gitIdentity("/clone", async (...call) => {
      args.push(call);
      return call[1] === "user.name"
        ? "  Real Name\n"
        : "user@example.invalid\n";
    }),
  ).toEqual({ name: "Real Name", email: "user@example.invalid" });
  expect(args).toEqual([
    ["/clone", "user.name"],
    ["/clone", "user.email"],
  ]);
  for (const [name, email] of [
    ["", "user@example.invalid"],
    ["User", ""],
    ["User\nCo-author", "user@example.invalid"],
  ] as const) {
    await expect(
      gitIdentity("/clone", async (_clone, key) =>
        key === "user.name" ? name : email,
      ),
    ).rejects.toThrow(/valid local Git/);
  }
  await expect(
    gitIdentity("/clone", async () => {
      throw new Error("secret diagnostic");
    }),
  ).rejects.toThrow(/^Set a valid/);
});
it("rejects a non-directory or bare Git Tirion home", async () => {
  await temporary(async (dir) => {
    await writeFile(join(dir, "HEAD"), "ref: refs/heads/main\n");
    await expect(validateHome(join(dir, "HEAD"))).rejects.toThrow(/directory/);
    await mkdir(join(dir, "objects"));
    await mkdir(join(dir, "refs"));
    await mkdir(join(dir, "user"));
    await expect(validateHome(join(dir, "user"))).rejects.toThrow(
      /Git repository/,
    );
  });
});
it("command reports usage or a sanitized operational failure", async () => {
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
  };
  expect(await fixOneCommand([], out)).toBe(2);
  expect(lines.at(-1)).toContain("usage:");
  expect(
    await fixOneCommand(
      [
        "--queue",
        "/missing-queue-wp4",
        "--task",
        "abcabcabcabc",
        "--clone",
        "/clone",
        "--work-root",
        "/work",
        "--tirion-home",
        "/night",
        "--fork",
        "a/b",
        "--project-key",
        "p",
      ],
      out,
    ),
  ).toBe(1);
  expect(lines.at(-1)).not.toContain("/missing-queue-wp4");
});
it("returns explicit process failures for pre-abort, missing executables, or raw spool errors", async () => {
  await temporary(async (dir) => {
    const options = {
      program: process.execPath,
      cwd: dir,
      args: ["-e", "console.log('raw');process.stdin.resume();"],
      env: {},
      prompt: Buffer.from("input"),
      timeoutMs: 1000,
      saveLaunch: async () => {},
    };
    await expect(runTirion({ ...options, program: "tirion" })).rejects.toThrow(
      /absolute/,
    );
    expect(
      (await runTirion({ ...options, signal: AbortSignal.abort() })).stopped,
    ).toBe("shutdown");
    expect(
      (await runTirion({ ...options, program: join(dir, "missing") })).stopped,
    ).toBe("launch-error");
    const chunks: Buffer[] = [];
    const got = await runTirion({
      ...options,
      onOutput: (_stream, chunk) => chunks.push(chunk),
    });
    expect(Buffer.concat(chunks)).toEqual(got.stdout);
    expect(
      (
        await runTirion({
          ...options,
          onOutput: () => {
            throw new Error("full");
          },
        })
      ).stopped,
    ).toBe("launch-error");
    await expect(readFile(join(dir, "no work"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  preparePython,
  sandboxExec,
  sandboxArgs,
  secretPath,
  validateSystemMounts,
  type SandboxProcess,
} from "../src/witness/sandbox.js";

const p = { executable: "/usr/bin/python3", mounts: [] };
const bwrapProbe = existsSync("/usr/bin/bwrap")
  ? spawnSync(
      "/usr/bin/bwrap",
      ["--unshare-all", "--ro-bind", "/", "/", "/usr/bin/true"],
      { encoding: "utf8", timeout: 3000 },
    )
  : null;
const bwrapSkipReason = !bwrapProbe
  ? "skipped: /usr/bin/bwrap is absent"
  : bwrapProbe.status !== 0
    ? `skipped: bwrap namespace probe failed (${(bwrapProbe.stderr || bwrapProbe.error?.message || "unknown error").trim()})`
    : "";

it("binds only the resolved localtime file from /etc, read-only", () => {
  const zone = "/usr/share/zoneinfo/Etc/UTC";
  const args = sandboxArgs(p, "/source", "/out", [], () => zone);
  expect(
    args.slice(
      args.indexOf("/etc/localtime") - 2,
      args.indexOf("/etc/localtime") + 1,
    ),
  ).toEqual(["--ro-bind", zone, "/etc/localtime"]);
  expect(args.filter((arg) => arg.startsWith("/etc"))).toEqual([
    "/etc/localtime",
  ]);
  const missing = sandboxArgs(p, "/source", "/out", [], () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  expect(missing).not.toContain("/etc/localtime");
  expect(() =>
    sandboxArgs(p, "/source", "/out", [], () => "/etc/other"),
  ).toThrow(/unsafe localtime/iu);
});

describe("sandbox process lifecycle", () => {
  it("uses a private process group and marks readiness only on bwrap's info channel", async () => {
    const { launch, child, data, info, errors } = simulated();
    const result = sandboxExec(undefined, { launch })(p, "/source", "/out", [
      "-V",
    ]);
    info.emit("data", Buffer.from('{"child-pid":123}'));
    data.emit("data", Buffer.from("Python 3.x\n"));
    errors.emit("data", Buffer.from("x".repeat(100)));
    errors.emit("data", Buffer.from(`${"x".repeat(506)}tail`));
    child.emit("close", 0);
    expect(await result).toEqual({
      code: 0,
      ready: true,
      timeout: false,
      stdout: "Python 3.x\n",
      stderr: `${"x".repeat(496)}tail`,
    });
    expect(launch.mock.calls[0]?.[0]).toBe("/usr/bin/bwrap");
    expect(launch.mock.calls[0]?.[2]).toMatchObject({
      env: {},
      detached: true,
    });
  });
  it("kills the process group at the deadline or when interrupted", async () => {
    vi.useFakeTimers();
    try {
      const first = simulated();
      const kill = vi.fn();
      const timed = sandboxExec(undefined, { launch: first.launch, kill })(
        p,
        "/source",
        "/out",
        [],
      );
      first.info.emit("data", "ready");
      vi.advanceTimersByTime(600_000);
      first.child.emit("close", null);
      expect(await timed).toMatchObject({ ready: true, timeout: true });
      const second = simulated();
      const abort = new AbortController();
      const stopped = sandboxExec(abort.signal, {
        launch: second.launch,
        kill,
      })(p, "/source", "/out", []);
      abort.abort();
      second.child.emit("close", null);
      await expect(stopped).rejects.toThrow(/interrupted/u);
      expect(kill.mock.calls).toEqual([[123], [123]]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("refuses a missing launcher and oversized output", async () => {
    const first = simulated();
    const missing = sandboxExec(undefined, { launch: first.launch })(
      p,
      "/source",
      "/out",
      [],
    );
    first.child.emit("error", new Error("not installed"));
    first.child.emit("close", null);
    await expect(missing).rejects.toThrow(/sandbox/u);
    const second = simulated();
    const kill = vi.fn();
    const limited = sandboxExec(undefined, { launch: second.launch, kill })(
      p,
      "/source",
      "/out",
      [],
    );
    second.data.emit("data", Buffer.alloc(16_000_001));
    second.child.emit("close", null);
    await expect(limited).rejects.toThrow(/output limit/u);
    expect(kill).toHaveBeenCalledWith(123);
  });
  it("checks the real destinations of system mounts before exposing them", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-system-"));
    const system = join(root, "sys");
    const alias = join(root, "alias");
    try {
      await mkdir(join(system, "clone"), { recursive: true });
      await symlink(system, alias);
      await expect(
        validateSystemMounts([join(system, "clone")], [alias]),
      ).rejects.toThrow(/outside/u);
      await expect(
        validateSystemMounts([join(alias, "clone")], [alias]),
      ).rejects.toThrow(/outside/u);
      await validateSystemMounts(
        [],
        [system, alias, join(system, "clone"), join(root, "missing")],
      );
      const loop = join(root, "loop");
      await symlink(loop, loop);
      await expect(validateSystemMounts([], [loop])).rejects.toThrow();
      await writeFile(join(system, ".env"), "");
      await expect(validateSystemMounts([], [system])).rejects.toThrow(
        /protected/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("mounts every real directory in a uv interpreter link chain", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-uv-"));
    const uv = join(root, "uv");
    const venv = join(root, "venv");
    const linkDir = join(uv, "cpython-3.13-linux-x86_64-gnu");
    const realDir = join(uv, "cpython-3.13.16-linux-x86_64-gnu");
    const program = join(venv, "bin", "python");
    try {
      await mkdir(join(venv, "bin"), { recursive: true });
      await mkdir(join(realDir, "lib"), { recursive: true });
      await symlink(realDir, linkDir);
      await symlink(join(linkDir, "bin", "python3.13"), program);
      await mkdir(join(realDir, "bin"));
      await symlink("/usr/bin/python3", join(realDir, "bin", "python3.13"));
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(linkDir, "bin")}\n`,
      );
      const python = await preparePython(program, []);
      expect(python.mounts).toEqual([venv, realDir, linkDir]);
      const args = sandboxArgs(python, "/source", "/out", []);
      const realIndex = args.indexOf(realDir);
      const linkIndex = args.indexOf(linkDir);
      expect(args.slice(realIndex - 1, realIndex + 2)).toEqual([
        "--ro-bind",
        realDir,
        realDir,
      ]);
      expect(args.slice(linkIndex - 1, linkIndex + 2)).toEqual([
        "--ro-bind",
        linkDir,
        linkDir,
      ]);
      expect(python.mounts).not.toContain(uv);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.skipIf(Boolean(bwrapSkipReason))(
    `starts the interpreter in the real bwrap sandbox${bwrapSkipReason ? ` (${bwrapSkipReason})` : ""}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "hg-bwrap-"));
      const venv = join(root, "venv");
      const uv = join(root, "uv");
      const alias = join(uv, "cpython-3.13-linux-x86_64-gnu");
      const real = join(uv, "cpython-3.13.16-linux-x86_64-gnu");
      const program = join(venv, "bin", "python");
      try {
        await mkdir(join(real, "lib"), { recursive: true });
        await mkdir(join(venv, "bin"), { recursive: true });
        await symlink(real, alias);
        await mkdir(join(alias, "bin"), { recursive: true });
        await symlink("/usr/bin/python3", join(alias, "bin", "python3.13"));
        await symlink(join(alias, "bin", "python3.13"), program);
        await writeFile(
          join(venv, "pyvenv.cfg"),
          `home = ${join(alias, "bin")}\n`,
        );
        const python = await preparePython(program, []);
        const result = await sandboxExec()(python, root, root, [
          "-c",
          "print('ok')",
        ]);
        expect(result.ready).toBe(true);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain("ok");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it("mounts uv Python from HOME and honors only pyvenv.cfg's linked home", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-home-"));
    const home = join(root, "home");
    const pythonRoot = join(
      home,
      ".local/share/uv/python/cpython-3.13.16-linux-x86_64-gnu",
    );
    const alias = join(
      home,
      ".local/share/uv/python/cpython-3.13-linux-x86_64-gnu",
    );
    const venv = join(home, "hg-work/venv");
    const program = join(venv, "bin", "python");
    try {
      vi.stubEnv("HOME", home);
      await mkdir(join(pythonRoot, "lib"), { recursive: true });
      await mkdir(join(pythonRoot, "bin"), { recursive: true });
      await mkdir(join(venv, "bin"), { recursive: true });
      await symlink("/usr/bin/python3", join(pythonRoot, "bin", "python3.13"));
      await symlink(pythonRoot, alias);
      await symlink(join(pythonRoot, "bin", "python3.13"), program);
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(alias, "bin")}\n`,
      );
      const prepared = await preparePython(program, []);
      expect(prepared.mounts).toContain(venv);
      expect(prepared.mounts).toContain(pythonRoot);
      expect(prepared.mounts).toContain(alias);
      expect(prepared.mounts).not.toContain(
        join(home, ".local/share/uv/python"),
      );
      await expect(preparePython(program, [alias])).rejects.toThrow(/Unsafe/u);
      const protectedAlias = join(home, ".ssh");
      await symlink(pythonRoot, protectedAlias);
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(protectedAlias, "bin")}\n`,
      );
      await expect(preparePython(program, [])).rejects.toThrow(/Unsafe/u);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("refuses Python mount sources that are HOME or contain HOME", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-home-boundary-"));
    const home = join(root, "home");
    const venv = join(root, "venv");
    try {
      vi.stubEnv("HOME", home);
      await mkdir(join(venv, "bin"), { recursive: true });
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(root, "bin"), { recursive: true });
      await mkdir(join(home, "lib"), { recursive: true });
      await mkdir(join(root, "lib"), { recursive: true });
      await symlink("/usr/bin/python3", join(home, "bin", "python3"));
      await symlink("/usr/bin/python3", join(root, "bin", "python3"));
      await symlink(
        join(home, "bin", "python3"),
        join(venv, "bin", "home-python"),
      );
      await symlink(
        join(root, "bin", "python3"),
        join(venv, "bin", "parent-python"),
      );
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(home, "bin")}\n`,
      );
      await expect(
        preparePython(join(venv, "bin", "home-python"), []),
      ).rejects.toThrow(/Unsafe/u);
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(root, "bin")}\n`,
      );
      await expect(
        preparePython(join(venv, "bin", "parent-python"), []),
      ).rejects.toThrow(/Unsafe/u);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("refuses HOME and parent directory aliases as mount destinations", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-home-destination-"));
    const venv = join(root, "venv");
    const realHome = join(root, "real-home");
    const homeAlias = join(root, "home-alias");
    const parent = join(root, "python-parent");
    const parentAlias = join(root, "parent-alias");
    const program = join(venv, "bin", "python");
    try {
      await mkdir(join(venv, "bin"), { recursive: true });
      await mkdir(join(realHome, "bin"), { recursive: true });
      await mkdir(join(realHome, "lib"), { recursive: true });
      await symlink(realHome, homeAlias);
      await symlink("/usr/bin/python3", program);
      vi.stubEnv("HOME", homeAlias);
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(homeAlias, "bin")}\n`,
      );
      await expect(preparePython(program, [])).rejects.toThrow(/Unsafe/u);

      await mkdir(join(parent, "bin"), { recursive: true });
      await mkdir(join(parent, "lib"), { recursive: true });
      await mkdir(join(parent, "home"), { recursive: true });
      await symlink(parent, parentAlias);
      vi.stubEnv("HOME", join(parentAlias, "home"));
      await writeFile(
        join(venv, "pyvenv.cfg"),
        `home = ${join(parentAlias, "bin")}\n`,
      );
      await expect(preparePython(program, [])).rejects.toThrow(/Unsafe/u);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("mounts just a dedicated venv and refuses secrets in it", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-venv-"));
    const venv = join(root, "venv");
    const program = join(venv, "bin", "python");
    try {
      await mkdir(join(venv, "bin"), { recursive: true });
      await symlink("/usr/bin/python3", program);
      await expect(preparePython("python3", [])).rejects.toThrow(/absolute/u);
      await expect(preparePython(program, [])).rejects.toThrow(/dedicated/u);
      await writeFile(
        join(venv, "pyvenv.cfg"),
        "ignored line\nother = value\nhome = /usr/bin\n",
      );
      expect(await preparePython(program, [])).toEqual({
        executable: program,
        mounts: [venv],
      });
      await writeFile(join(venv, "pyvenv.cfg"), "home =\n");
      expect(await preparePython(program, [])).toEqual({
        executable: program,
        mounts: [venv],
      });
      await expect(preparePython(program, [root])).rejects.toThrow(/Unsafe/u);
      await mkdir(join(venv, ".git"));
      await expect(preparePython(program, [])).rejects.toThrow(/Unsafe/u);
      await rm(join(venv, ".git"), { recursive: true });
      await mkdir(join(venv, ".gnupg"));
      await expect(preparePython(program, [])).rejects.toThrow(/protected/u);
      await rm(join(venv, ".gnupg"), { recursive: true });
      await writeFile(join(venv, ".env"), "");
      await expect(preparePython(program, [])).rejects.toThrow(/protected/u);
      expect(secretPath("sub/.env.local")).toBe(true);
      expect(secretPath("sub/.tirion/session")).toBe(true);
      expect(secretPath("tests/test_example.py")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function simulated() {
  const child = new EventEmitter();
  const data = new EventEmitter();
  const info = new EventEmitter();
  const errors = new EventEmitter();
  const value = Object.assign(child, {
    pid: 123,
    stdout: data,
    stdio: [null, data, errors, info],
  }) as unknown as SandboxProcess;
  const launch = vi.fn<
    (path: string, args: string[], options: unknown) => SandboxProcess
  >(() => value);
  return { launch, child, data, info, errors };
}

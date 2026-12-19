import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { runTirion, stopOrphan, tirionArgs } from "../src/fixer/process.js";
import { atomicWrite } from "../src/store/atomic-write.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readProcessIdentity } from "../src/store/process-identity.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = {
  PATH: "/usr/bin",
  HOME: "/tmp/home",
  TIRION_HOME: "/tmp/night",
  NO_COLOR: "1",
};
const invocation = {
  cwd: process.cwd(),
  session: "hg-a123-012345abcdef-a1",
  resume: false,
  resultPath: "/tmp/result.json",
  profile: "chatgpt",
  model: "gpt-6.2-sol",
  effort: "low",
};
it("uses pinned args and resumes only when explicitly requested", () => {
  expect(tirionArgs(invocation)).toEqual([
    "--cd",
    invocation.cwd,
    "--prompt",
    "-",
    "--session-id",
    invocation.session,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--allow-network=deny",
    "--shell-sandbox",
    "required",
    "--no-subagents",
    "--no-memory-auto-save",
    "--build-provider-profile",
    "chatgpt",
    "--build-base-model",
    "gpt-6.2-sol",
    "--reasoning-effort",
    "low",
    "--max-model-requests",
    "12",
    "--timeout",
    "600",
    "--format",
    "jsonl",
    "--result-file",
    "/tmp/result.json",
  ]);
  expect(tirionArgs({ ...invocation, resume: true })).toContain(
    "--resume-existing",
  );
});
it("records actual process identity before releasing stdin and passes exactly the supplied env", async () => {
  const folder = await mkdtemp(join(tmpdir(), "wp4-fake-"));
  try {
    const record = join(folder, "record.json");
    const script = `import fs from 'node:fs'; let text=''; for await(const chunk of process.stdin) text+=chunk; console.log(JSON.stringify({text, env:process.env, args:process.argv.slice(1), identity:JSON.parse(fs.readFileSync(process.argv[1]))}));`;
    const result = await runTirion({
      program: process.execPath,
      cwd: folder,
      args: ["--input-type=module", "-e", script, record, "tag"],
      env,
      prompt: Buffer.from("prompt\n"),
      timeoutMs: 5_000,
      saveLaunch: (value) =>
        atomicWrite(record, Buffer.from(JSON.stringify(value))),
    });
    expect(result.exitCode).toBe(0);
    const received = JSON.parse(result.stdout.toString());
    expect(received).toMatchObject({
      text: "prompt\n",
      env,
      args: [record, "tag"],
      identity: {
        pid: expect.any(Number),
        startTicks: expect.stringMatching(/^\d+$/),
      },
    });
    expect(
      Object.keys(received.env).sort((a, b) => a.localeCompare(b)),
    ).toEqual(Object.keys(env).sort((a, b) => a.localeCompare(b)));
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual(
      received.identity,
    );
    expect(await stopOrphan(received.identity)).toBe("gone");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
const command = (script: string) => ({
  program: process.execPath,
  cwd: process.cwd(),
  args: ["-e", script],
  env,
  prompt: Buffer.from("prompt"),
  timeoutMs: 2_000,
  saveLaunch: async () => {},
});
it("does not release the prompt when the identity write fails", async () => {
  const result = await runTirion({
    ...command("process.stdin.on('data', () => console.log('worked'))"),
    saveLaunch: async () => {
      throw new Error("disk failed");
    },
  });
  expect(result.stopped).toBe("launch-error");
  expect(result.stdout.length).toBe(0);
});
it("shutdown stops a descendant in the same process group", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wp4-process-group-"));
  const marker = join(dir, "descendant");
  const script = `const cp=require('node:child_process'); const fs=require('node:fs'); process.stdin.on('end',()=>{const p=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(${JSON.stringify(marker)}, String(p.pid));}); process.stdin.resume();`;
  const controller = new AbortController();
  const pending = runTirion({
    ...command(script),
    cwd: dir,
    signal: controller.signal,
    timeoutMs: 5_000,
  });
  let pid = 0;
  try {
    await expect
      .poll(async () => {
        pid = Number(await readFile(marker, "utf8").catch(() => "0"));
        return pid > 0;
      })
      .toBe(true);
    expect(await readProcessIdentity(pid)).not.toBeNull();
    controller.abort();
    expect((await pending).stopped).toBe("shutdown");
    await expect.poll(() => readProcessIdentity(pid)).toBeNull();
  } finally {
    controller.abort();
    await pending;
    if (pid && (await readProcessIdentity(pid))) process.kill(pid, "SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
it("does not signal a live PID from the wrong host, boot, or process group", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  const done = once(child, "exit");
  try {
    const identity = await readProcessIdentity(child.pid!);
    if (!identity) throw new Error("helper vanished");
    expect(await stopOrphan({ ...identity, host: "another-host" })).toBe(
      "different",
    );
    expect(await stopOrphan({ ...identity, bootId: "another-boot" })).toBe(
      "different",
    );
    expect(await stopOrphan({ ...identity, startTicks: "0" })).toBe(
      "different",
    );
    expect(await readProcessIdentity(identity.pid)).toEqual(identity);
    await expect(stopOrphan(identity)).rejects.toThrow(
      /not its process group leader/,
    );
    expect(await readProcessIdentity(identity.pid)).toEqual(identity);
  } finally {
    child.kill("SIGKILL");
    await done;
  }
});
it("stops the launch if the injected watchdog cannot be armed", async () => {
  const result = await runTirion({
    ...command("process.stdin.resume();setInterval(()=>{},1000)"),
    sleep: async () => {
      throw new Error("clock unavailable");
    },
  });
  expect(result.stopped).toBe("launch-error");
});
it("kills on deadline, shutdown, or excessive output", async () => {
  const loop = command("process.stdin.resume(); setInterval(() => {}, 1000)");
  expect((await runTirion({ ...loop, timeoutMs: 100 })).stopped).toBe(
    "deadline",
  );
  const controller = new AbortController();
  const run = runTirion({
    ...loop,
    signal: controller.signal,
    saveLaunch: async () => controller.abort(),
  });
  expect((await run).stopped).toBe("shutdown");
  const big = await runTirion(
    command("process.stdout.write(Buffer.alloc(21_000_000));"),
  );
  expect(big.stopped).toBe("output-cap");
  expect(big.stdout.length).toBe(20_000_000);
});

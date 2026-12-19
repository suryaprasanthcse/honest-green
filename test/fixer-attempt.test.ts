import { expect, it } from "vitest";
import {
  advanceAttempt,
  initialAttempt,
  waitUntil,
  type AttemptState,
} from "../src/fixer/attempt.js";
import { classifyExit } from "../src/fixer/classify.js";
const now = 1000;
const exit = (exitCode: number, stderr = "") =>
  classifyExit({ exitCode, stderr, nowMs: now });
const step = (state: AttemptState, code: number, stderr = "") =>
  advanceAttempt(state, exit(code, stderr), now, state.resume);
it("uses only two fresh attempts and maps hard stops and timeout", () => {
  const first = initialAttempt();
  const second = step(first, 1);
  expect(second).toMatchObject({ attempt: 2, launch: 1, resume: false });
  expect(step(second, 1).terminal).toBe("E03_FIXER_FAILED");
  expect(step(first, 2).terminal).toBe("TIRION_FLAGS");
  expect(step(first, 1, "login required").terminal).toBe("E09_SIGN_IN");
  expect(step(second, 143, "timed out").terminal).toBe("E01_FIXER_TIMEOUT");
  expect(step(first, 0).terminal).toBe("accepted");
});
it("continues a dropped session twice and uses a fresh attempt for a missing session", () => {
  const first = step(initialAttempt(), 75);
  expect(first).toMatchObject({
    attempt: 1,
    launch: 2,
    resume: true,
    wait: { until: 31_000, reason: "connection" },
  });
  const second = step(first, 75);
  expect(second.wait?.until).toBe(121_000);
  expect(step(second, 75).terminal).toBe("E04_CONNECTION_LOST");
  expect(step(first, 3)).toMatchObject({
    attempt: 2,
    launch: 1,
    resume: false,
  });
});
it("tries a possible quota only once and does not guess without both usage facts", () => {
  const result = classifyExit({
    exitCode: 1,
    stderr: "unexpected",
    nowMs: now,
    result: {
      exit_code: 1,
      exit_classification: "failure",
      tools: { successes: 0 },
      usage: { turn: { provider_request_attempts: 1 } },
    },
  });
  const first = advanceAttempt(initialAttempt(), result, now, false);
  expect(first).toMatchObject({
    attempt: 1,
    launch: 2,
    resume: true,
    wait: { until: 901_000, reason: "possible-limit" },
  });
  expect(advanceAttempt(first, result, now, true).attempt).toBe(2);
  expect(step(initialAttempt(), 1).attempt).toBe(2);
});
it("follows the interrupted and unsolicited session-not-found branches without inventing completion", () => {
  const first = initialAttempt();
  const interrupted = classifyExit({
    exitCode: null,
    stderr: "",
    nowMs: now,
    stopped: "shutdown",
  });
  const resumed = advanceAttempt(first, interrupted, now, false);
  expect(resumed).toMatchObject({
    launch: 2,
    resume: true,
    recovered: true,
    terminal: null,
  });
  expect(advanceAttempt(resumed, interrupted, now, true)).toMatchObject({
    attempt: 2,
    launch: 1,
    resume: false,
    terminal: null,
  });
  expect(step(first, 3)).toMatchObject({
    attempt: 2,
    launch: 1,
    resume: false,
  });
});
it("waits on the injected clock and heartbeats every five minutes", async () => {
  let time = 0;
  const beats: number[] = [];
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    heartbeat: async () => {
      beats.push(time);
    },
  };
  await waitUntil(910_000, clock);
  expect(time).toBe(910_000);
  expect(beats).toEqual([300_000, 600_000, 900_000]);
});

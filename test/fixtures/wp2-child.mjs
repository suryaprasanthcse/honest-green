import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      return next(specifier.replace(/\.js$/, ".ts"), context);
    }
    return next(specifier, context);
  },
});

const { openRunStore } = await import("../../src/store/run-store.ts");
const { makeStepIdentity } = await import("../../src/store/keys.ts");
const [runDir, point] = process.argv.slice(2);
const runId = "20261220T223000-a1b2";
const pause = async () => {
  process.send("ready");
  await new Promise((resolve) => process.once("message", resolve));
};
const store = await openRunStore({
  runDir,
  runId,
  launch: { stdin_closed: true, restart_source: "supervise.sh" },
  hooks: {
    async afterPrefix(kind, path) {
      if (
        point === "step" &&
        kind === "atomic" &&
        path.endsWith("05-prompt.json.tmp")
      )
        await pause();
      if (
        point === "event" &&
        kind === "event" &&
        process.env.WP2_ARMED === "yes"
      )
        await pause();
    },
  },
});
if (point === "lock") await pause();
for (const [step, file] of [
  ["P4", "04-ir.json"],
  ["P5", "05-prompt.json"],
]) {
  await store.runStep(
    {
      identity: makeStepIdentity({
        runId,
        taskId: null,
        step,
        version: 1,
        reads: {},
      }),
      file,
      decode: (value) => value,
    },
    () => {
      appendFileSync(join(runDir, "invocations"), `${step}\n`, { flush: true });
      if (point === "event" && step === "P5") process.env.WP2_ARMED = "yes";
      return { step };
    },
  );
  if (point === "between" && step === "P4") await pause();
}
await store.close();
process.disconnect();

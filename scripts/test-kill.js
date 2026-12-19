import { spawnSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const vitest = fileURLToPath(
  new URL("../node_modules/vitest/vitest.mjs", import.meta.url),
);
const plug = spawnSync(
  process.execPath,
  [vitest, "run", "test/cli.test.ts", "-t", "isolated pull-the-plug"],
  { stdio: "inherit" },
);
if (plug.status !== 0) process.exit(plug.status ?? 1);
for (let iteration = 1; iteration <= 20; iteration += 1) {
  console.log(`SIGKILL test ${iteration}/20`);
  const result = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "test/store-kill.test.ts",
      "test/fixer-kill.test.ts",
      "test/wp6-kill.test.ts",
    ],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.error(`SIGKILL test failed at iteration ${iteration}`);
    process.exitCode = result.status ?? 1;
    break;
  }
}

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const points = ["KP1", "KP4", "KP5"];
const fixture = fileURLToPath(
  new URL("../../test/fixtures/wp7-plug.mjs", import.meta.url),
);
function caseProcess(point: string) {
  return new Promise<boolean>((resolve) => {
    const child = spawn(process.execPath, [fixture, point], {
      stdio: ["ignore", "inherit", "inherit"],
      env: { PATH: "/usr/bin:/bin" },
    });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}
export async function plugCommand(
  args: string[],
  output: (line: string) => void,
) {
  const cases =
    args.length === 1 && args[0] === "--all"
      ? points
      : points.filter(
          (point) =>
            args.length === 2 && args[0] === "--at" && args[1] === point,
        );
  if (!cases.length) {
    output("Usage: nightshift plug-test --at KP1|KP4|KP5 | --all");
    return 2;
  }
  let failed = false;
  for (const point of cases) {
    const pass = await caseProcess(point);
    if (!pass) failed = true;
    output(`SIMULATED ${point}: ${pass ? "V1–V9 PASS" : "FAIL"}`);
  }
  return failed ? 1 : 0;
}

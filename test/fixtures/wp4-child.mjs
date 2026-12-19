import { registerHooks } from "node:module";
import { Buffer } from "node:buffer";
import process from "node:process";
import { join } from "node:path";
registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier.startsWith(".") &&
        specifier.endsWith(".js") &&
        !context.parentURL?.includes("node_modules")
        ? specifier.replace(/\.js$/u, ".ts")
        : specifier,
      context,
    );
  },
});
const { atomicWrite } = await import("../../src/store/atomic-write.ts");
const { runTirion } = await import("../../src/fixer/process.ts");
const dir = process.argv[2];
const fake = `import fs from 'node:fs'; let prompt=''; for await (const chunk of process.stdin) prompt += chunk; fs.writeFileSync(process.argv[1], prompt || 'EOF'); setInterval(() => {}, 500);`;
await runTirion({
  program: process.execPath,
  cwd: dir,
  args: ["--input-type=module", "-e", fake, join(dir, "work")],
  env: { PATH: "/usr/bin", HOME: dir, TIRION_HOME: dir, NO_COLOR: "1" },
  prompt: Buffer.from("did work"),
  timeoutMs: 10_000,
  saveLaunch: async (identity) => {
    await atomicWrite(
      join(dir, "process.json"),
      Buffer.from(JSON.stringify(identity)),
    );
    process.send?.(identity);
    await new Promise(() => undefined);
  },
});

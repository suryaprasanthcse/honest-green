import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const binDirectory = resolve(root, "node_modules", ".bin");
const link = resolve(binDirectory, "nightshift");
mkdirSync(binDirectory, { recursive: true });
rmSync(link, { force: true });
symlinkSync("../../dist/cli.js", link);
chmodSync(resolve(root, "dist", "cli.js"), 0o755);
copyFileSync(
  resolve(root, "src/witness/ast_facts.py"),
  resolve(root, "dist/witness/ast_facts.py"),
);

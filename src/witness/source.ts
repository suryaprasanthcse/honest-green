import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../store/canonical-json.js";
import type { TaskIr } from "../picker/task-ir.js";
import type { Validation } from "./checks.js";

export type Source = {
  syntax_ok: boolean;
  names: Record<string, JsonValue[]>;
  asserts: Record<string, string[]>;
  skips: string[];
  xfails: string[];
  suppressions: number;
};
export type AstReport = {
  base: Source;
  head: Source;
  shape: Validation & { validator?: string };
  completeness: Validation & {
    listed?: number;
    replaced?: number;
    missing?: TaskIr["issue"]["uses"];
  };
};

const script = fileURLToPath(new URL("./ast_facts.py", import.meta.url));
export async function readAst(
  base: string,
  head: string,
  rule: string | null,
  literal: string | null,
  uses: TaskIr["issue"]["uses"],
): Promise<AstReport> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-I", "-B", script], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.stdout.on("data", (data: Buffer) => {
      bytes += data.length;
      if (bytes > 16_000_000) child.kill("SIGKILL");
      else chunks.push(data);
    });
    child.stdin.end(JSON.stringify({ base, head, literal, rule, uses }));
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("Witness AST reader failed"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()) as AstReport);
      } catch (error) {
        reject(error);
      }
    });
  });
}

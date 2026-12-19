import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { compareCodeUnits, isObject } from "./canonical-json.js";
import { taskIdPattern } from "./keys.js";
import { entries } from "./run-paths.js";
import { stepSchema } from "./run-step.js";

export interface ResumableTask {
  taskId: string;
  startedAt: string;
}
const numbered = /^(?:0[1-9]|1[0-4])-[\w-]+\.json$/u;

async function startTime(path: string, taskId: string): Promise<string | null> {
  const text = await readFile(path, "utf8");
  try {
    const step: unknown = JSON.parse(text);
    if (
      isObject(step) &&
      step.schema === stepSchema &&
      step.status === "done" &&
      step.task_id === taskId &&
      typeof step.started_at === "string"
    )
      return step.started_at;
  } catch {
    return null;
  }
  return null;
}

async function examineTask(
  root: string,
  taskId: string,
): Promise<ResumableTask | null> {
  const dir = join(root, taskId);
  const files = (await entries(dir)).filter(
    (entry) => entry.isFile() && numbered.test(entry.name),
  );
  const starts: string[] = [];
  for (const file of files) {
    const started = await startTime(join(dir, file.name), taskId);
    if (started === null) continue;
    if (file.name === "14-verdict.json") return null;
    starts.push(started);
  }
  const startedAt = starts.sort(compareCodeUnits)[0];
  return startedAt === undefined ? null : { taskId, startedAt };
}

export async function findResumableTasks(
  runDir: string,
): Promise<ResumableTask[]> {
  const root = join(runDir, "tasks");
  const result: ResumableTask[] = [];
  for (const entry of await entries(root)) {
    if (!entry.isDirectory() || !taskIdPattern.test(entry.name)) continue;
    const task = await examineTask(root, entry.name);
    if (task !== null) result.push(task);
  }
  return result.sort(
    (a, b) =>
      a.startedAt.localeCompare(b.startedAt) ||
      a.taskId.localeCompare(b.taskId),
  );
}

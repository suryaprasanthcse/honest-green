import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadSecrets } from "../config/secrets.js";
import { policySha256 } from "../config/policy.js";
import { createSonarClient } from "../picker/sonar-client.js";
import {
  canonicalJson,
  sha256,
  type JsonObject,
} from "../store/canonical-json.js";
import { readEvents } from "../store/events.js";
import { runIdPattern, taskIdPattern } from "../store/keys.js";
import { openRunStore } from "../store/run-store.js";
import { loadJson, objectValue } from "./files.js";
import { TaskInterrupted, type JobDeps } from "./job.js";
import {
  closedStdin,
  configShow,
  findTirion,
  gitIdentity,
} from "./local-options.js";
import {
  checkEffectiveConfig,
  loadFixerConfig,
  tirionEnv,
  validateHome,
} from "./provider.js";
import { loadQueued, runStages } from "./stages.js";
import { gitLocal, inside, type Git } from "./worktree.js";

const settingsPath = new URL("../../config/fixer.json", import.meta.url);
const templatePath = new URL("../../prompts/fix-v1.md", import.meta.url);
export const readFixTemplate = () => readFile(templatePath, "utf8");
export interface FixOneOptions {
  queue: string;
  task: string;
  clone: string;
  workRoot: string;
  tirionHome: string;
  fork: string;
  projectKey: string;
}
export interface FixOneDeps extends Pick<
  JobDeps,
  "execute" | "sleep" | "stop" | "signal"
> {
  git?: Git;
  program?: string;
  configCommand?: JobDeps["configCommand"];
  identity?: typeof gitIdentity;
  freshIssue?: (key: string) => Promise<unknown>;
  now?: () => number;
}

const flags = new Map([
  ["--queue", "queue"],
  ["--task", "task"],
  ["--clone", "clone"],
  ["--work-root", "workRoot"],
  ["--tirion-home", "tirionHome"],
  ["--fork", "fork"],
  ["--project-key", "projectKey"],
]);
const usage =
  "usage: nightshift fix-one --queue <folder> --task <task_id> --clone <folder> --work-root <folder> --tirion-home <folder> --fork <owner/repo> --project-key <key>";
function validateTask(options: FixOneOptions): void {
  if (
    !taskIdPattern.test(options.task) ||
    !/^[\w.-]+\/[\w.-]+$/u.test(options.fork) ||
    !/^[\w.:-]+$/u.test(options.projectKey)
  )
    throw new Error(usage);
}
export function fixOneArgs(args: string[]): FixOneOptions {
  const entries: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = flags.get(args[index]!);
    const val = args[index + 1];
    if (!key || Object.hasOwn(entries, key) || !val || val.startsWith("--"))
      throw new Error(usage);
    entries[key] = val;
  }
  if (Object.keys(entries).length !== flags.size) throw new Error(usage);
  const options = entries as unknown as FixOneOptions;
  validateTask(options);
  return options;
}

function checkLocation(left: string, right: string) {
  if (inside(left, right) || inside(right, left))
    throw new Error("Queue, clone, work root and Tirion home must be separate");
}
async function paths(input: FixOneOptions): Promise<FixOneOptions> {
  const queue = await realpath(input.queue);
  const clone = await realpath(input.clone);
  const tirionHome = await validateHome(input.tirionHome);
  const workRoot = resolve(input.workRoot);
  for (const [left, right] of [
    [queue, clone],
    [queue, workRoot],
    [queue, tirionHome],
    [clone, workRoot],
    [clone, tirionHome],
    [tirionHome, workRoot],
  ] as const)
    checkLocation(left, right);
  return { ...input, queue, clone, tirionHome, workRoot };
}

async function pinRun(
  options: FixOneOptions,
  deps: FixOneDeps,
  store: Awaited<ReturnType<typeof openRunStore>>,
  runId: string,
  config: JsonObject,
  template: string,
  now: number,
) {
  const stable = {
    run_id: runId,
    mode: "fix-one",
    policy_sha256: policySha256,
    fork: options.fork,
    project_key: options.projectKey,
    clone: options.clone,
    work_root: options.workRoot,
    tirion_home: options.tirionHome,
    fixer: config,
    prompt_sha256: sha256(template),
  };
  const saved = await loadJson(join(options.queue, "run.json"));
  if (saved === null) {
    const identity = await (deps.identity ?? gitIdentity)(options.clone);
    const plannedEnd = now + 390 * 60_000;
    await store.writeArtifact("run.json", {
      ...stable,
      identity,
      started_ms: now,
      planned_end_ms: plannedEnd,
    });
    return { identity, plannedEnd };
  }
  const record = objectValue(saved);
  const existing = Object.fromEntries(
    Object.keys(stable).map((key) => [key, record[key]]),
  ) as JsonObject;
  if (
    !Object.keys(stable).every((key) => Object.hasOwn(record, key)) ||
    canonicalJson(existing) !== canonicalJson(stable) ||
    typeof record.planned_end_ms !== "number" ||
    !Number.isSafeInteger(record.planned_end_ms)
  )
    throw new Error(
      "Fixer configuration or provenance differs from the pinned run",
    );
  const { name, email } = objectValue(record.identity);
  if (typeof name !== "string" || typeof email !== "string" || !name || !email)
    throw new Error("Invalid pinned Git identity");
  return { identity: { name, email }, plannedEnd: record.planned_end_ms };
}

export async function launchInfo(
  options: Pick<FixOneOptions, "tirionHome">,
  deps: FixOneDeps,
) {
  const env = tirionEnv(options.tirionHome, process.env);
  const program = deps.program ?? (await findTirion(env.PATH!));
  if (!isAbsolute(program))
    throw new Error("Tirion executable must be absolute");
  const config = await loadFixerConfig(settingsPath);
  const configCommand =
    deps.configCommand ?? ((args, cwd) => configShow(program, args, cwd, env));
  await checkEffectiveConfig(config, (args) =>
    configCommand(args, options.tirionHome),
  );
  return { config, env, program, configCommand };
}

export async function fixOne(input: FixOneOptions, deps: FixOneDeps = {}) {
  validateTask(input);
  const options = await paths(input);
  const first = (await readEvents(join(options.queue, "events.jsonl")))
    .events[0];
  if (!first || !runIdPattern.test(first.run_id) || first.event !== "run.start")
    throw new Error("No valid saved run for fix-one");
  if (typeof first.data?.fork === "string" && first.data.fork !== options.fork)
    throw new Error("Fork differs from saved intake");
  const launch = await launchInfo(options, deps);
  const secrets = loadSecrets(
    fileURLToPath(new URL("../../.env", import.meta.url)),
  );
  const knownValues = Object.values(secrets).filter((value): value is string =>
    Boolean(value),
  );
  const now = deps.now ?? Date.now;
  const store = await openRunStore({
    runDir: options.queue,
    runId: first.run_id,
    knownValues,
    now: () => new Date(now()),
    launch: { stdin_closed: closedStdin() },
  });
  try {
    const files = {
      dir: options.queue,
      prefix: `tasks/${options.task}`,
      runId: first.run_id,
      taskId: options.task,
      store,
    };
    const queued = await loadQueued(files, options.projectKey);
    const template = await readFixTemplate();
    const pinned = await pinRun(
      options,
      deps,
      store,
      first.run_id,
      launch.config,
      template,
      now(),
    );
    const client = createSonarClient({
      fetch,
      sleep: (ms) => (deps.sleep ?? sleep)(ms),
      ...(secrets.SONAR_TOKEN ? { token: secrets.SONAR_TOKEN } : {}),
    });
    const freshIssue =
      deps.freshIssue ?? (async (key) => (await client.getIssue(key)).value);
    return await runStages(
      files,
      {
        ...options,
        queued,
        identity: pinned.identity,
        freshIssue,
        git: deps.git ?? gitLocal,
        template,
      },
      { ...deps, ...launch, now, plannedEnd: pinned.plannedEnd },
    );
  } finally {
    await store.close();
  }
}

function commandError(error: unknown, output: (line: string) => void): void {
  if (error instanceof TaskInterrupted) {
    output("interrupted: rerun fix-one to resume");
    return;
  }
  if (
    error instanceof Error &&
    /^(?:Night Tirion configuration|Tirion home|Tirion executable|Fixer configuration|Invalid Fixer configuration|Queue, clone|No valid saved run|Task is not in|Fork differs|Set a valid local Git)/u.test(
      error.message,
    )
  ) {
    output(error.message);
    return;
  }
  output("fix-one failed; inspect the run's local evidence");
}
export async function fixOneCommand(
  args: string[],
  output: (line: string) => void,
  deps: FixOneDeps = {},
): Promise<number> {
  let options: FixOneOptions;
  try {
    options = fixOneArgs(args);
  } catch {
    output(usage);
    return 2;
  }
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    const signal = deps.signal
      ? AbortSignal.any([deps.signal, shutdown.signal])
      : shutdown.signal;
    const outcome = await fixOne(options, { ...deps, signal });
    if (outcome.kind === "captured") {
      output(`captured ${outcome.headSha}`);
      return 0;
    }
    output(`${outcome.kind}: ${outcome.codes.join(", ")}`);
    return outcome.codes.includes("TIRION_FLAGS") ? 2 : 1;
  } catch (error) {
    commandError(error, output);
    return 1;
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

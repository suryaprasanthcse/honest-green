import { policySha256 } from "../config/policy.js";
import { launchInfo, readFixTemplate } from "../fixer/fix-one.js";
import { closedStdin, gitIdentity } from "../fixer/local-options.js";
import { createRunId } from "../picker/intake.js";
import {
  killSwitch,
  resumeOptions,
  resumeUsage,
  runOptions,
  runUsage,
  UsageError,
} from "./options.js";
import { findPlan, planDir, safeConfig, savePlan } from "./plan.js";
import { runNight, type RunDeps } from "./run.js";
import { fixerDigest } from "./task.js";

async function create(args: string[], deps: RunDeps) {
  const options = await runOptions(args);
  const config = await safeConfig(options.config);
  const fixer = deps.taskServices?.fixer ?? {};
  const [identity, launch, template] = await Promise.all([
    (fixer.identity ?? gitIdentity)(config.clone),
    launchInfo({ tirionHome: config["tirion-home"] }, fixer),
    readFixTemplate(),
  ]);
  const startedMs = deps.clock?.now() ?? Date.now();
  const plan = {
    ...options,
    config,
    id: createRunId(new Date(startedMs)),
    startedMs,
    policySha: policySha256,
    identity,
    fixerSha: fixerDigest(launch.config, template),
  };
  await savePlan(plan);
  return plan;
}

function signals() {
  const shutdown = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (shutdown.signal.aborted) process.exit(signal === "SIGTERM" ? 143 : 130);
    shutdown.abort(signal);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return {
    signal: shutdown.signal,
    close() {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    },
  };
}

export async function nightCommand(
  command: "run" | "resume",
  args: string[],
  output: (line: string) => void,
  deps: RunDeps = {},
) {
  if (Object.hasOwn(process.env, killSwitch)) {
    output(
      `nightshift ${command} refuses to run with the plug-test kill switch set`,
    );
    return 2;
  }
  const shutdown = signals();
  try {
    const input = command === "resume" ? await resumeOptions(args) : null;
    const plan = input ? await findPlan(input) : await create(args, deps);
    if (input) await safeConfig(plan.config);
    output(`nightshift ${command}: ${planDir(plan)}`);
    await runNight(
      plan,
      {
        stdin: closedStdin(),
        ...(input ? { source: input.source } : {}),
        signal: shutdown.signal,
      },
      deps,
    );
    output(`nightshift finished: ${plan.id}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      output(command === "run" ? runUsage : resumeUsage);
      output(error.message);
      return 2;
    }
    output(
      `nightshift ${command} did not finish; inspect local evidence before resuming`,
    );
    return 1;
  } finally {
    shutdown.close();
  }
}

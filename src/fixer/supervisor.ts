import type { Sandbox, SandboxRunCommand } from "@future-agi/omega-core";
import {
  runTirion,
  type LaunchOptions,
  type ProcessReceipt,
} from "./process.js";

const deny = async (): Promise<never> => {
  throw new Error("Fixer sandbox only permits its pinned Tirion invocation");
};
export async function superviseTirion(
  options: LaunchOptions,
  launch: typeof runTirion = runTirion,
): Promise<ProcessReceipt> {
  // WP2 persists launch evidence. Omega only holds the live delegation here.
  const { InMemorySubagentSessionStore, SubagentSupervisor } =
    await import("@future-agi/omega-core/subagents");
  const supervisor = new SubagentSupervisor({
    store: new InMemorySubagentSessionStore(),
    maxConcurrent: 1,
    maxDepth: 1,
  });
  let receipt: ProcessReceipt | undefined;
  const sandbox: Sandbox = {
    mode: "none",
    readFile: deny,
    writeFile: deny,
    listFiles: deny,
    deleteFile: deny,
    run: async (command: SandboxRunCommand) => {
      if (
        receipt ||
        command.command !== options.program ||
        command.cwd !== options.cwd ||
        command.timeoutMs !== options.timeoutMs ||
        JSON.stringify(command.args) !== JSON.stringify(options.args)
      )
        return deny();
      receipt = await launch({
        ...options,
        ...(command.signal ? { signal: command.signal } : {}),
      });
      return {
        exitCode: receipt.exitCode ?? 1,
        stdout: "",
        stderr: "",
        timedOut: receipt.stopped === "deadline",
        cancelled: receipt.stopped === "shutdown",
      };
    },
  };
  try {
    const session = await supervisor.start({
      task: "P6 Tirion invocation",
      sandbox,
      profile: {
        id: "fixer",
        name: "Fixer",
        runtime: "code-agent",
        command: options.program,
        args: options.args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
      },
      ...(options.signal ? { signal: options.signal } : {}),
      traceValueFree: true,
    });
    await supervisor.wait(session.id);
    if (!receipt) throw new Error("Omega did not run the Fixer invocation");
    return receipt;
  } finally {
    supervisor.dispose();
  }
}

import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasCode } from "../store/atomic-write.js";
import { policy } from "../config/policy.js";
import { launchInfo } from "../fixer/fix-one.js";
import {
  configShow,
  findExecutable,
  gitIdentity,
} from "../fixer/local-options.js";
import { validateHome } from "../fixer/provider.js";
import { profileName } from "../picker/intake-source.js";
import { createSonarClient } from "../picker/sonar-client.js";
import { isObject } from "../store/canonical-json.js";
import { strictJson } from "../gatekeeper/strict-json.js";
import { createSonar, mainSnapshot } from "../tools/sonar-check.js";
import { createRunner } from "../witness/runner.js";
import { preparePython, sandboxExec } from "../witness/sandbox.js";
import { nightConfig, type NightConfig } from "./options.js";
import {
  boundedFetch,
  credentials,
  diskBytes,
  nightClock,
  readMain,
} from "./services.js";

export function doctorArgs(args: string[]) {
  const pending = args.filter((arg) => arg !== "--online");
  if (args.length - pending.length > 1) return null;
  if (!pending.length)
    return { online: args.includes("--online"), config: undefined };
  if (
    pending.length === 2 &&
    pending[0] === "--config" &&
    pending[1] &&
    !pending[1].startsWith("--")
  )
    return { online: args.includes("--online"), config: pending[1] };
  return null;
}

type Check = (name: string, test: () => Promise<boolean>) => Promise<void>;
const localProbes = {
  show: configShow,
  find: findExecutable,
  identity: gitIdentity,
  launch: launchInfo,
  home: validateHome,
  python: preparePython,
  sandbox: sandboxExec,
  disk: diskBytes,
  credentials,
};
export type DoctorDeps = Partial<typeof localProbes> & {
  fetch?: typeof fetch;
  now?: () => number;
};
type Probes = typeof localProbes;
function evaluate(output: (line: string) => void) {
  let pass = true;
  const check: Check = async (name, test) => {
    const ok = await test().catch(() => false);
    if (!ok) pass = false;
    output(`${name}: ${ok ? "yes" : "no"}`);
  };
  return { check, status: () => (pass ? 0 : 1) };
}

async function pythonChecks(config: NightConfig, check: Check, probes: Probes) {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-doctor-"));
  try {
    const out = join(dir, "out");
    await mkdir(out);
    const work = join(dir, "work");
    await mkdir(work);
    const excluded = [
      config.clone,
      config["work-root"],
      config["sandbox-root"],
      config["runs-root"],
      config["tirion-home"],
    ];
    const sandbox = probes.sandbox();
    const runner = createRunner(sandbox);
    for (const [minor, program] of [
      ["3.8", config.python38],
      ["3.13", config.python313],
    ] as const) {
      await check(`Python ${minor} environment`, async () => {
        const python = await probes.python(program, excluded);
        await runner.fingerprint(python, work, out, minor);
        const result = await sandbox(python, work, out, [
          "-c",
          "import pytest, pytest_cov, coverage",
        ]);
        return result.ready && !result.timeout && result.code === 0;
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function githubPermissions(
  config: NightConfig,
  fetch: typeof globalThis.fetch,
  token: string | undefined,
) {
  if (!token) return false;
  const get = (repo: string) =>
    fetch(`https://api.github.com/repos/${repo}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "honest-green-nightshift",
      },
    });
  const fork = await get(config.fork);
  if (!fork.ok) return false;
  const data: unknown = await fork.json();
  if (
    !isObject(data) ||
    data.full_name !== config.fork ||
    !isObject(data.permissions) ||
    data.permissions.pull !== true
  )
    return false;
  const upstream = await get("arrow-py/arrow");
  if (upstream.status === 404) return true;
  if (!upstream.ok) return false;
  const parent: unknown = await upstream.json();
  if (!isObject(parent) || !isObject(parent.permissions)) return false;
  return ["admin", "maintain", "push"].every(
    (key) => (parent.permissions as Record<string, unknown>)[key] === false,
  );
}
function validOauthStatus(status: unknown, profile: string, now: number) {
  if (
    !isObject(status) ||
    status.profile !== profile ||
    status.status !== "ok" ||
    status.effective_source !== "oauth" ||
    status.oauth_configured !== true ||
    !isObject(status.oauth_token) ||
    typeof status.oauth_token.expires_at !== "string"
  )
    return false;
  const expiresAt = Date.parse(status.oauth_token.expires_at);
  return Number.isFinite(expiresAt) && expiresAt >= now + 12 * 60 * 60 * 1000;
}
function signedIn(raw: string, profile: string, now: number) {
  let value: unknown;
  try {
    value = strictJson(raw);
  } catch {
    return false;
  }
  if (!isObject(value) || value.schema !== 1 || value.command !== "auth.status")
    return false;
  if (!isObject(value.data) || !Array.isArray(value.data.statuses))
    return false;
  const statuses = value.data.statuses;
  if (statuses.length !== 1) return false;
  return validOauthStatus(statuses[0], profile, now);
}
async function onlineChecks(
  config: NightConfig,
  check: Check,
  launch: ReturnType<typeof launchInfo>,
  probes: Probes,
  fetcher: typeof fetch,
  now: () => number,
) {
  const { secrets } = probes.credentials();
  const fetch = boundedFetch(fetcher);
  await check("Tirion signed in", async () => {
    const { env, program } = await launch;
    const raw = await probes.show(
      program,
      ["auth", "status", "chatgpt", "--json"],
      config["tirion-home"],
      env,
    );
    return signedIn(raw, "chatgpt", now());
  });
  await check("Fork token can read fork without upstream write access", () =>
    githubPermissions(config, fetch, secrets.GITHUB_TOKEN_FORK),
  );
  await check("SonarQube profile and main revision", async () => {
    const token = secrets.SONAR_TOKEN;
    const project = config["project-key"];
    const client = createSonarClient({
      fetch,
      sleep: nightClock.sleep,
      ...(token ? { token } : {}),
    });
    const sonar = createSonar(project, fetch, token);
    const [main, profile, analyses] = await Promise.all([
      readMain(config.fork, fetch),
      client.getProfile(project),
      sonar.analyses(),
    ]);
    return (
      profileName(profile.value) === policy.expectedPythonProfile &&
      mainSnapshot(analyses, main.sha) !== null
    );
  });
}
async function atLeastDisk(
  path: string,
  disk: typeof diskBytes,
): Promise<boolean> {
  try {
    return (await disk(path)) >= 10 * 1024 ** 3;
  } catch (error) {
    const parent = dirname(path);
    return (
      hasCode(error, "ENOENT") &&
      parent !== path &&
      (await atLeastDisk(parent, disk))
    );
  }
}
export async function nightDoctor(
  input: NonNullable<ReturnType<typeof doctorArgs>>,
  output: (line: string) => void,
  deps: DoctorDeps = {},
) {
  const probes = { ...localProbes, ...deps };
  const { check, status } = evaluate(output);
  const config = await nightConfig(input.config).catch(() => null);
  await check("Night configuration", async () => config !== null);
  if (!config) return 1;
  const env = { HOME: process.env.HOME ?? "/dev/null", PATH: "/usr/bin:/bin" };
  const home = probes.home(config["tirion-home"]);
  const launch = home.then((tirionHome) => probes.launch({ tirionHome }, {}));
  void launch.catch(() => undefined);
  await check("Tirion home outside git", async () => Boolean(await home));
  await check("Tirion provider, roles and routing", async () =>
    Boolean(await launch),
  );
  await check("gh present", async () =>
    Boolean(
      await probes.show(
        config.gh ?? (await probes.find("gh", process.env.PATH ?? "")),
        ["--version"],
        process.cwd(),
        env,
      ),
    ),
  );
  await check("Git identity", async () =>
    Boolean(await probes.identity(config.clone)),
  );
  await check("bwrap works", async () => {
    await probes.show(
      "/usr/bin/bwrap",
      ["--unshare-all", "--ro-bind", "/", "/", "--", "/usr/bin/true"],
      process.cwd(),
      env,
    );
    return true;
  });
  await pythonChecks(config, check, probes);
  await check("Disk >= 10 GiB", async () =>
    (
      await Promise.all(
        [config["work-root"], config["sandbox-root"], config["runs-root"]].map(
          (path) => atLeastDisk(path, probes.disk),
        ),
      )
    ).every(Boolean),
  );
  await check("GITHUB_TOKEN_FORK set", async () =>
    Boolean(probes.credentials().secrets.GITHUB_TOKEN_FORK),
  );
  if (input.online)
    await onlineChecks(
      config,
      check,
      launch,
      probes,
      deps.fetch ?? globalThis.fetch,
      deps.now ?? Date.now,
    );
  else output("Online go/no-go checks: skipped (use --online)");
  return status();
}

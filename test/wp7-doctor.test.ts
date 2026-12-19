import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadFixerConfig } from "../src/fixer/provider.js";
import {
  doctorArgs,
  nightDoctor,
  type DoctorDeps,
} from "../src/workflow/doctor.js";

const fixture = async (path: string) =>
  JSON.parse(
    await readFile(new URL(`./fixtures/${path}.json`, import.meta.url), "utf8"),
  );
const fork = "test-owner/arrow";
const secret = "fixture-only-token";
const account = "fixture-account@example.invalid";

it("checks online readiness without exposing account or keys and never calls network offline", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-doctor-"));
  const file = join(root, "night.json");
  const config = {
    fork,
    "project-key": "test-owner_arrow",
    "runs-root": join(root, "runs"),
    clone: join(root, "clone"),
    "work-root": join(root, "work"),
    "sandbox-root": join(root, "sandbox"),
    "tirion-home": join(root, "tirion"),
    python38: "/py38/bin/python",
    python313: "/py313/bin/python",
  };
  try {
    await writeFile(file, JSON.stringify(config));
    const analyses = await fixture("services/sonar-analyses");
    const profile = await fixture("sonar/profiles");
    const authOk = await fixture("tirion/auth-status-ok");
    const authSignedOut = await fixture("tirion/auth-status-signed-out");
    let auth = JSON.stringify(authOk);
    let upstream: Response | null = null;
    let deniedFork: Response | null = null;
    let tokenAvailable = true;
    let wrongSha = false;
    const fetcher = vi.fn<typeof fetch>(async (input, options) => {
      const url = new URL(String(input));
      expect(options?.method ?? "GET").toBe("GET");
      if (url.pathname === `/repos/${fork}/commits/master`)
        return Response.json(
          { sha: wrongSha ? "f".repeat(40) : analyses.analyses[0].revision },
          { headers: { date: "Sat, 19 Dec 2026 10:00:00 GMT" } },
        );
      if (url.pathname === `/repos/${fork}`) {
        expect(new Headers(options?.headers).get("authorization")).toBe(
          `Bearer ${secret}`,
        );
        return (
          deniedFork ??
          Response.json({ full_name: fork, permissions: { pull: true } })
        );
      }
      if (url.pathname === "/repos/arrow-py/arrow")
        return (
          upstream ??
          Response.json({
            permissions: { admin: false, maintain: false, push: false },
          })
        );
      if (url.pathname.endsWith("/component")) return Response.json(profile);
      if (url.pathname.endsWith("/search")) return Response.json(analyses);
      throw new Error("Unexpected request to a stand-in");
    });
    const show = vi.fn<NonNullable<DoctorDeps["show"]>>(
      async (program, args) => {
        expect(program.startsWith("/")).toBe(true);
        if (args[0] === "auth") {
          expect(args).toEqual(["auth", "status", "chatgpt", "--json"]);
          return auth;
        }
        return "present";
      },
    );
    const deps: DoctorDeps = {
      show,
      now: () => Date.parse("2026-12-28T00:00:00Z"),
      fetch: fetcher,
      disk: async () => 12 * 1024 ** 3,
      credentials: () => ({
        knownValues: [secret],
        secrets: {
          GITHUB_TOKEN_FORK: tokenAvailable ? secret : undefined,
          SONAR_TOKEN: secret,
          GEMINI_API_KEY: undefined,
          GROQ_API_KEY: undefined,
        },
      }),
      find: async () => "/stand-ins/gh",
      home: async (path) => path,
      identity: async () => ({ name: "Fixture", email: account }),
      launch: async () => ({
        config: await loadFixerConfig(
          new URL("../config/fixer.json", import.meta.url),
        ),
        program: "/stand-ins/tirion",
        env: {},
        configCommand: async () => "{}",
      }),
      python: async (executable) => ({ executable, mounts: [] }),
      sandbox: () => async (python) => {
        const minor = python.executable.includes("py38") ? "3.8" : "3.13";
        return {
          ready: true,
          timeout: false,
          code: 0,
          stdout: JSON.stringify({ minor, version: minor, packages: [] }),
          stderr: "",
        };
      },
    };
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    const offline = doctorArgs(["--config", file])!;
    expect(await nightDoctor(offline, out, deps)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect(show.mock.calls.some(([, args]) => args[0] === "auth")).toBe(false);
    const online = doctorArgs(["--online", "--config", file])!;
    expect(await nightDoctor(online, out, deps)).toBe(0);
    expect(lines).toContain("Tirion signed in: yes");
    auth = JSON.stringify(authSignedOut);
    expect(await nightDoctor(online, out, deps)).toBe(1);
    expect(lines).toContain("Tirion signed in: no");
    const authCase = (change: (status: Record<string, unknown>) => void) => {
      const value = structuredClone(authOk) as {
        data: { statuses: Array<Record<string, unknown>> };
      };
      change(value.data.statuses[0]!);
      return JSON.stringify(value);
    };
    const rejected = [
      [
        "expired token",
        authCase((status) => {
          (status.oauth_token as Record<string, unknown>).expires_at =
            "2026-12-27T23:59:59Z";
        }),
      ],
      [
        "token ending in 11 hours",
        authCase((status) => {
          (status.oauth_token as Record<string, unknown>).expires_at =
            "2026-12-28T11:00:00Z";
        }),
      ],
      [
        'status "expired"',
        authCase((status) => {
          status.status = "expired";
        }),
      ],
      [
        "OAuth not configured",
        authCase((status) => {
          status.oauth_configured = false;
        }),
      ],
      [
        "other profile",
        authCase((status) => {
          status.profile = "other";
        }),
      ],
      [
        "API key source",
        authCase((status) => {
          status.effective_source = "api_key";
        }),
      ],
      [
        "two statuses",
        JSON.stringify({
          ...authOk,
          data: {
            ...authOk.data,
            statuses: [...authOk.data.statuses, ...authOk.data.statuses],
          },
        }),
      ],
      ["broken JSON", "{"],
      [
        "duplicate JSON members",
        JSON.stringify(authOk).replace(
          '"status":"ok"',
          '"status":"not_configured","status":"ok"',
        ),
      ],
    ] as const;
    for (const [name, response] of rejected) {
      auth = response;
      lines.length = 0;
      expect(await nightDoctor(online, out, deps), name).toBe(1);
      expect(lines).toContain("Tirion signed in: no");
    }
    auth = JSON.stringify(authOk);
    upstream = Response.json({
      permissions: { admin: false, maintain: false, push: true },
    });
    expect(await nightDoctor(online, out, deps)).toBe(1);
    expect(lines).toContain(
      "Fork token can read fork without upstream write access: no",
    );
    upstream = new Response("", { status: 404 });
    wrongSha = true;
    expect(await nightDoctor(online, out, deps)).toBe(1);
    expect(lines).toContain("SonarQube profile and main revision: no");
    wrongSha = false;
    for (const [forkReply, upstreamReply] of [
      [new Response(null, { status: 403 }), null],
      [Response.json(null), null],
      [
        Response.json({
          full_name: "wrong-owner/arrow",
          permissions: { pull: true },
        }),
        null,
      ],
      [Response.json({ full_name: fork }), null],
      [Response.json({ full_name: fork, permissions: { pull: false } }), null],
      [null, new Response(null, { status: 503 })],
      [null, Response.json(null)],
      [null, Response.json({})],
    ] as const) {
      deniedFork = forkReply;
      upstream = upstreamReply;
      lines.length = 0;
      expect(await nightDoctor(online, out, deps)).toBe(1);
      expect(lines).toContain(
        "Fork token can read fork without upstream write access: no",
      );
    }
    tokenAvailable = false;
    fetcher.mockClear();
    expect(await nightDoctor(online, out, deps)).toBe(1);
    expect(
      fetcher.mock.calls.some(([url]) =>
        String(url).endsWith(`/repos/${fork}`),
      ),
    ).toBe(false);
    tokenAvailable = true;
    const disk = vi.fn(async (path: string) => {
      if (path === root) return 12 * 1024 ** 3;
      throw Object.assign(new Error("missing output directory"), {
        code: "ENOENT",
      });
    });
    expect(await nightDoctor(offline, out, { ...deps, disk })).toBe(0);
    expect(disk).toHaveBeenCalledWith(root);
    expect(
      await nightDoctor(offline, out, {
        ...deps,
        disk: async () => {
          throw Object.assign(new Error("unavailable"), { code: "EACCES" });
        },
      }),
    ).toBe(1);
    const failedHomeLines: string[] = [];
    expect(
      await nightDoctor(offline, (line) => failedHomeLines.push(line), {
        ...deps,
        home: async () => {
          throw new Error("home is unsafe");
        },
      }),
    ).toBe(1);
    expect(failedHomeLines).toContain("Tirion home outside git: no");
    expect(failedHomeLines).toContain("Tirion provider, roles and routing: no");
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).not.toContain(account);
    expect(doctorArgs(["--online", "--online"])).toBeNull();
    expect(
      await nightDoctor(
        { ...offline, config: join(root, "missing.json") },
        out,
        deps,
      ),
    ).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { canonicalJson, sha256 } from "../store/canonical-json.js";

export const nightAllowance = {
  weeklyReserveBasisPoints: 1000,
  marginPercent: 125,
  solFiveHourBasisPoints: 100,
  solWeeklyBasisPoints: 50,
} as const;

export const policy = {
  version: "wp3-1",
  allowlist: {
    "python:S1481": { tier: 1, merge: false, name: "Unused local variable" },
    "python:S117": { tier: 1, merge: false, name: "Local variable naming" },
    "python:S125": { tier: 1, merge: false, name: "Commented-out code" },
    "python:S6397": {
      tier: 1,
      merge: false,
      name: "Character class with one character",
    },
    "python:S7492": {
      tier: 1,
      merge: false,
      name: "Unpack this comprehension",
    },
    "python:S1871": {
      tier: 1,
      merge: false,
      name: "Two branches with the same body",
    },
    "python:S1192": { tier: 2, merge: true, name: "Repeated string literal" },
  },
  pageSize: 500,
  maxPageRetries: 3,
  httpWaitsMs: [5000, 20000, 60000],
  analysisTimeoutMs: 900000,
  analysisPollMs: 20000,
  expectedPythonProfile: "Sonar way comprehensive",
  frozenDotFiles: true,
  mainBranch: "master",
  taskIr: {
    maxHunks: 12,
    maxFiles: 1,
    promptVersion: "fix-v1",
    fixerProvider: "chatgpt",
    fixerModel: "gpt-6.2-sol",
  },
  frozenPaths: [
    "tests/**",
    "docs/**",
    ".github/**",
    "requirements/**",
    "pyproject.toml",
    "setup.cfg",
    "tox.ini",
    ".pre-commit-config.yaml",
    "sonar-project.properties",
    ".sonarcloud.properties",
    "**/conftest.py",
    "LICENSE",
  ],
  effortLimitMin: 15,
  maxSecondaryLocations: 8,
  windows: { s1192Radius: 8, otherRadius: 20, maxLines: 200 },
  limits: {
    s1192ChangedLines: 60,
    otherChangedLines: 40,
    defaultDeletedNet: 0,
    s1481DeletedNet: 1,
  },
  budget: { maxModelRequests: 12, timeoutS: 600, attempts: 2 },
  fixer: {
    promptCharacters: 12_000,
    outputBytes: 20_000_000,
    timeoutGraceMs: 60_000,
    heartbeatMs: 300_000,
    quotaRetryMs: 900_000,
    quotaGraceMs: 120_000,
    reconnectMs: [30_000, 120_000],
    activeLimitMs: 45 * 60_000,
  },
  checks: { pythons: ["3.8", "3.13"], fullTests: true },
  testFiles: { "arrow/locales.py": "tests/test_locales.py" },
  probeIntervalMs: 1800000,
} as const;

export const policySha256 = sha256(
  canonicalJson({
    ...policy,
    httpWaitsMs: [...policy.httpWaitsMs],
    frozenPaths: [...policy.frozenPaths],
    fixer: { ...policy.fixer, reconnectMs: [...policy.fixer.reconnectMs] },
    checks: { ...policy.checks, pythons: [...policy.checks.pythons] },
  }),
);
export type Policy = typeof policy;
export type AllowedRule = keyof typeof policy.allowlist;

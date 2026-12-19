import { policy } from "../config/policy.js";

export interface SonarClientOptions {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  baseUrl?: string;
  token?: string;
}
export class SonarHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`SonarQube request failed with HTTP ${status}`);
    this.status = status;
  }
}
export interface SonarResponse<T> {
  value: T;
  bytes: Uint8Array;
}
export async function getJson<T>(
  request: () => Promise<Response>,
  sleep: SonarClientOptions["sleep"],
  service: string,
  httpError: (status: number) => Error,
): Promise<SonarResponse<T>> {
  for (const wait of [...policy.httpWaitsMs, null]) {
    let response: Response | undefined;
    try {
      response = await request();
    } catch {
      if (wait === null) throw new Error(`${service} request failed`);
    }
    if (response?.status === 200) {
      try {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
          value: JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          ) as T,
          bytes,
        };
      } catch {
        throw new Error(`Invalid UTF-8 or JSON from ${service}`);
      }
    }
    if (wait === null) throw httpError(response!.status);
    await sleep(wait);
  }
  throw new Error(`${service} request failed`);
}

export function createSonarClient(options: SonarClientOptions) {
  const base = (options.baseUrl ?? "https://sonarcloud.io").replace(/\/$/u, "");
  if (new URL(base).origin !== "https://sonarcloud.io")
    throw new Error("Sonar base URL must be https://sonarcloud.io");
  async function get<T>(
    path: string,
    params: Record<string, string>,
  ): Promise<SonarResponse<T>> {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(params))
      url.searchParams.set(key, value);
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    return getJson<T>(
      () => options.fetch(url, { method: "GET", headers }),
      options.sleep,
      "SonarQube",
      (status) => new SonarHttpError(status),
    );
  }
  return {
    getIssues: (projectKey: string, page: number) =>
      get<Record<string, unknown>>("/api/issues/search", {
        componentKeys: projectKey,
        issueStatuses: "OPEN,CONFIRMED",
        ps: String(policy.pageSize),
        p: String(page),
        additionalFields: "_all",
      }),
    getProfile: (projectKey: string) =>
      get<Record<string, unknown>>("/api/measures/component", {
        component: projectKey,
        metricKeys: "quality_profiles",
      }),
    getAnalyses: (projectKey: string) =>
      get<Record<string, unknown>>("/api/project_analyses/search", {
        project: projectKey,
      }),
    getBranches: (projectKey: string) =>
      get<Record<string, unknown>>("/api/project_branches/list", {
        project: projectKey,
      }),
    getIssue: (issueKey: string) =>
      get<Record<string, unknown>>("/api/issues/search", { issues: issueKey }),
  };
}
export type SonarClient = ReturnType<typeof createSonarClient>;

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  checkEffectiveConfig,
  parseFixerConfig,
  tirionEnv,
} from "../src/fixer/provider.js";
const config = () =>
  JSON.parse(
    readFileSync(new URL("../config/fixer.json", import.meta.url), "utf8"),
  );
const configShow = (key: string) => {
  const json = readFileSync(
    new URL(`./fixtures/tirion/config-show/${key}.json`, import.meta.url),
    "utf8",
  );
  const err = readFileSync(
    new URL(`./fixtures/tirion/config-show/${key}.err`, import.meta.url),
    "utf8",
  );
  if (!json.trim() && err.trim()) throw new Error(err);
  return json.trim() ? json : "{}";
};
it("pins ChatGPT and explains why Gemini and fallback cannot be selected", () => {
  expect(parseFixerConfig(config()).providers.chatgpt).toMatchObject({
    model: "gpt-6.2-sol",
    utility_model: "gpt-6-luna",
    effort: "low",
  });
  expect(() => parseFixerConfig({ ...config(), provider: "gemini" })).toThrow(
    /S3.*20/,
  );
  expect(() => parseFixerConfig({ ...config(), fallback: "gemini" })).toThrow(
    /S3.*20/,
  );
  expect(() => parseFixerConfig({ ...config(), paid: true })).toThrow(
    /invalid/i,
  );
  expect(
    tirionEnv("/night", {
      HOME: "/home",
      PATH: "/bin",
      OPENAI_API_KEY: "x",
      GEMINI_API_KEY: "y",
    }),
  ).toEqual({
    PATH: "/bin",
    HOME: "/home",
    TIRION_HOME: "/night",
    NO_COLOR: "1",
  });
});
it("rejects malformed model settings and incomplete environment inputs", () => {
  const value = config();
  expect(() => parseFixerConfig(null)).toThrow(/invalid/i);
  expect(() => parseFixerConfig({ ...value, providers: [] })).toThrow(
    /invalid/i,
  );
  expect(() =>
    parseFixerConfig({
      ...value,
      providers: {
        ...value.providers,
        chatgpt: { ...value.providers.chatgpt, model: "sol" },
      },
    }),
  ).toThrow(/invalid/i);
  expect(() => tirionEnv("/night", { PATH: "/usr/bin" })).toThrow(/HOME/);
  expect(() => tirionEnv("/night", { HOME: "/home" })).toThrow(/PATH/);
});
it("reads every real config-show answer and accepts only the supported disabled routing values", async () => {
  const keys = [
    "roles.build",
    "roles.utility",
    "routing.enabled",
    "role_options.build.service_tier",
    "role_options.utility.service_tier",
  ];
  const seen: string[] = [];
  await checkEffectiveConfig(parseFixerConfig(config()), async (args) => {
    const key = args[2]!;
    seen.push(key);
    return configShow(key);
  });
  expect(seen).toEqual(keys);
  for (const value of [false, "false", "off"]) {
    await expect(
      checkEffectiveConfig(parseFixerConfig(config()), async (args) => {
        const key = args[2]!;
        if (key === "routing.enabled")
          return JSON.stringify({ data: { field: key, value } });
        return configShow(key);
      }),
    ).resolves.toBeUndefined();
  }
  for (const value of [true, "on", "0", null]) {
    await expect(
      checkEffectiveConfig(parseFixerConfig(config()), async (args) => {
        const key = args[2]!;
        if (key === "routing.enabled")
          return JSON.stringify({ data: { field: key, value } });
        return configShow(key);
      }),
    ).rejects.toThrow("routing.enabled");
  }
});
it("refuses explicitly fast Build or Utility settings", async () => {
  for (const fastRole of ["build", "utility"]) {
    await expect(
      checkEffectiveConfig(parseFixerConfig(config()), async (args) => {
        const key = args[2]!;
        if (key === `role_options.${fastRole}.service_tier`)
          return JSON.stringify({ data: { field: key, value: "fast" } });
        return configShow(key);
      }),
    ).rejects.toThrow(/must not use Fast/);
  }
});
it("rejects unreadable required config, while tolerating Tirion's not-found Utility tier", async () => {
  const source = parseFixerConfig(config());
  await expect(
    checkEffectiveConfig(source, async (args) => {
      if (args[2] === "roles.build") throw new Error("unreadable role");
      return configShow(args[2]!);
    }),
  ).rejects.toThrow("roles.build");
  await expect(
    checkEffectiveConfig(source, async (args) => {
      if (args[2] === "routing.enabled") throw new Error("unreadable routing");
      return configShow(args[2]!);
    }),
  ).rejects.toThrow("routing.enabled");
  expect(
    JSON.parse(
      readFileSync(
        new URL(
          "./fixtures/tirion/config-show/no.such.key.err",
          import.meta.url,
        ),
        "utf8",
      ),
    ).error.kind,
  ).toBe("not_found");
  expect(
    JSON.parse(
      readFileSync(
        new URL(
          "./fixtures/tirion/config-show/role_options.utility.service_tier.err",
          import.meta.url,
        ),
        "utf8",
      ),
    ).error.kind,
  ).toBe("not_found");
});
it("checks effective roles through injected config show, rejecting drift without echoing values", async () => {
  const source = parseFixerConfig(config());
  const seen: string[][] = [];
  const command = async (args: string[]) => {
    seen.push(args);
    const fields: Record<string, string> = {
      "roles.build": "profile:chatgpt/gpt-6.2-sol",
      "roles.utility": "profile:chatgpt/gpt-6-luna",
      "routing.enabled": "false",
    };
    return JSON.stringify({
      data: { field: args[2], value: fields[args[2]!] },
    });
  };
  await checkEffectiveConfig(source, command);
  expect(seen).toContainEqual(["config", "show", "roles.utility", "--json"]);
  await expect(
    checkEffectiveConfig(source, async () =>
      JSON.stringify({ data: { value: "private" } }),
    ),
  ).rejects.toThrow("roles.build");
});

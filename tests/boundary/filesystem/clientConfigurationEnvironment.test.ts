import { expectResultValue } from "../../support/expectResultValue.js";
import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  clientRegistrationEntry,
  effectiveClientServer,
  parseClientConfiguration,
  serializeClientConfiguration,
} from "../../../src/application/ClientConfigurationDocument.js";
import {
  clientConfigurationAligned,
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  clientRegistrationEnvironment,
  clientRegistrationEnvironmentDetails,
  clientRegistrationEnvironmentDetailsWithBudget,
} from "../../../src/application/ClientRegistrationEnvironment.js";
import { snapshotEnvironment } from "../../../src/process/snapshotEnvironment.js";

import { ok } from "../../../src/domain/result.js";
import { MCP_STARTUP_POLICY } from "../../../src/config/mcpStartupPolicy.js";
import {
  cursorJsonClient,
  supportedClientRegistrationProfile,
} from "../../fixtures/clientRegistrationProfile.js";

const staleOwnedCommand = ["npx", "-y", "rea-agents@6.6.0", "mcp"] as const;

it.concurrent.for([
  {
    platform: "win32",
    env: {
      rea_analysis_provider: "binary-ninja-headless",
      rea_binary_ninja_startup_timeout_ms: "810000",
    },
    deadline: 930_000,
  },
  {
    platform: "linux",
    env: {
      REA_ANALYSIS_PROVIDER: "auto",
      REA_BINARY_NINJA_STARTUP_TIMEOUT_MS: "810000",
    },
    deadline: 450_000,
  },
  {
    platform: "win32",
    env: {
      rea_analysis_provider: "ghidra",
      rea_ghidra_startup_timeout_ms: "17000",
      rea_ghidra_decompile_timeout_seconds: "420",
    },
    deadline: 557_000,
  },
  {
    platform: "win32",
    env: {
      rea_analysis_provider: "hopper",
      rea_hopper_startup_timeout_ms: "85000",
    },
    deadline: 205_000,
  },
  {
    platform: "win32",
    env: { rea_jeb_mcp_timeout_ms: "800000" },
    deadline: 920_000,
  },
  {
    platform: "linux",
    env: {
      rea_analysis_provider: "hopper",
      rea_hopper_startup_timeout_ms: "85000",
    },
    deadline: 450_000,
  },
] as const)(
  "writes the deadline derived from $env on $platform",
  async ({ platform, env, deadline }, { onTestFinished }) => {
    const root = await createTestTempDirectory(
      "rea-registration-launch-deadline-",
      onTestFinished,
    );
    const configPath = join(root, "mcp.json");
    const original = JSON.stringify({
      mcpServers: {
        rea: { command: "npx", args: ["-y", "rea-agents@6.6.0", "mcp"], env },
      },
    });
    await writeFile(configPath, original);
    const client = {
      name: "kimi",
      registrationProfile: supportedClientRegistrationProfile("kimi"),
      format: "kimi",
      configPath,
    } as const;
    expect(
      await configureClientConfiguration(
        client,
        {},
        staleOwnedCommand,
        undefined,
        platform,
        {},
      ),
    ).toEqual({
      status: "configured",
      backupPath: `${configPath}.rea.backup`,
    });
    const current = expectResultValue(
      parseClientConfiguration(await readFile(configPath, "utf8"), "kimi"),
    );
    expect(current.servers.rea).toMatchObject({ toolTimeoutMs: deadline });
    expect(current.servers.rea).toHaveProperty("env", env);
  },
);

it("writes the selected headless startup budget on first setup and preserves a longer deadline", async () => {
  const root = await createTestTempDirectory("rea-registration-headless-");
  const configPath = join(root, "mcp.json");
  const client = {
    name: "kimi",
    registrationProfile: supportedClientRegistrationProfile("kimi"),
    format: "kimi",
    configPath,
  } as const;
  const environment = {
    REA_ANALYSIS_PROVIDER: "binary-ninja-headless",
    REA_BINARY_NINJA_STARTUP_TIMEOUT_MS: "810000",
  };
  const configure = () =>
    configureClientConfiguration(
      client,
      environment,
      staleOwnedCommand,
      undefined,
      "linux",
      {},
    );
  expect(await configure()).toMatchObject({ status: "configured" });
  const read = async () =>
    JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: { rea: { toolTimeoutMs: number } };
    };
  const current = await read();
  expect(current.mcpServers.rea).toMatchObject({
    env: environment,
    startupTimeoutMs: MCP_STARTUP_POLICY.clientStartupTimeoutMs,
    toolTimeoutMs: 930_000,
  });
  current.mcpServers.rea.toolTimeoutMs = 1_000_000;
  await writeFile(configPath, JSON.stringify(current));
  await configure();
  expect((await read()).mcpServers.rea.toolTimeoutMs).toBe(1_000_000);
});

it.each([
  ["binary-ninja-headless", "REA_GHIDRA_STARTUP_TIMEOUT_MS", false],
  ["binary-ninja-headless", "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS", false],
  ["binary-ninja-headless", "REA_HOPPER_STARTUP_TIMEOUT_MS", false],
  ["binary-ninja-headless", "REA_BINARY_NINJA_STARTUP_TIMEOUT_MS", true],
  ["binary-ninja-headless", "REA_JEB_MCP_TIMEOUT_MS", true],
  ["ghidra", "REA_HOPPER_STARTUP_TIMEOUT_MS", false],
  ["ghidra", "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS", true],
  ["hopper", "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS", false],
  ["hopper", "REA_GHIDRA_STARTUP_TIMEOUT_MS", false],
  ["hopper", "REA_HOPPER_STARTUP_TIMEOUT_MS", true],
  ["auto", "REA_BINARY_NINJA_STARTUP_TIMEOUT_MS", false],
  ["auto", "REA_GHIDRA_STARTUP_TIMEOUT_MS", true],
  ["auto", "REA_HOPPER_STARTUP_TIMEOUT_MS", true],
] as const)(
  "derives the %s deadline with expression-backed %s",
  async (provider, setting, required) => {
    const parsed = expectResultValue(
      parseClientConfiguration(
        `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          REA_ANALYSIS_PROVIDER: ${provider}
          ${setting}: !!js caller.timeout
`,
        "dsh",
      ),
    );
    const details = await clientRegistrationEnvironmentDetailsWithBudget(
      parsed,
      undefined,
      {},
      "effective",
      undefined,
      "linux",
    );
    if (required) {
      expect(details).toMatchObject({
        ok: false,
        error: { settings: [{ setting }] },
      });
      return;
    }
    const resolved = expectResultValue(details);
    expect(resolved.timeoutInputs.analysisProvider).toBe(provider);
    expect(resolved.unresolvedSettings).toEqual(new Set([setting]));
  },
);

it("preserves owner-parsed registration facts and revalidates later inspections", async () => {
  const home = await createTestTempDirectory("rea-registration-snapshot-");
  const configPath = join(home, "mcp.json");
  const environment = {
    REA_ANALYSIS_PROVIDER: "ida",
    REA_IDA_MCP_CONFIG: "/tmp/rea-registration.json/",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  };
  const original = JSON.stringify({
    mcpServers: {
      rea: {
        command: "npx",
        args: ["-y", "rea-agents@6.6.0", "mcp"],
        env: environment,
        startupTimeoutMs: MCP_STARTUP_POLICY.clientStartupTimeoutMs,
        toolTimeoutMs: 450_000,
      },
    },
  });
  await writeFile(configPath, original);
  const client = {
    name: "kimi",
    registrationProfile: supportedClientRegistrationProfile("kimi"),
    format: "kimi",
    configPath,
  } as const;
  let providerTimeoutMs = 17;
  const observedBudgets = new Set<number>();
  const resolveBudget = async (
    provider: string,
    observedEnvironment: Readonly<Record<string, string>>,
  ) => {
    expect(observedEnvironment.REA_IDA_MCP_CONFIG).toBe(
      environment.REA_IDA_MCP_CONFIG,
    );
    expect(provider).toBe("ida");
    observedBudgets.add(providerTimeoutMs);
    return ok(providerTimeoutMs);
  };

  expect(
    await clientConfigurationAligned(
      client,
      {},
      staleOwnedCommand,
      resolveBudget,
    ),
  ).toBe(true);
  expect(observedBudgets.has(17)).toBe(true);

  expect(
    await inspectClientConfiguration(
      client,
      {},
      staleOwnedCommand,
      resolveBudget,
    ),
  ).toEqual({ status: "already_current" });
  providerTimeoutMs = 1_000_000;
  expect(
    await inspectClientConfiguration(
      client,
      {},
      staleOwnedCommand,
      resolveBudget,
    ),
  ).toEqual({ status: "update", backupPath: `${configPath}.rea.backup` });
  expect(observedBudgets.has(providerTimeoutMs)).toBe(true);
  expect(await readFile(configPath, "utf8")).toBe(original);
  await expect(access(`${configPath}.rea.backup`)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.concurrent.for(["win32", "linux"] as const)(
  "uses the selected %s identity when inspecting lowercase registration settings",
  async (platform, { onTestFinished }) => {
    const home = await createTestTempDirectory(
      "rea-selected-platform-env-",
      onTestFinished,
    );
    const path = join(home, ".cursor/mcp.json");
    await mkdir(join(home, ".cursor"));
    await writeFile(
      path,
      JSON.stringify({
        mcpServers: {
          rea: clientRegistrationEntry(
            "json",
            currentClientRegistrationCommand({ platform }),
            { rea_analysis_provider: "invalid provider" },
          ),
        },
      }),
    );
    const statuses = await readClientRegistrationStatuses(
      home,
      currentClientRegistrationCommand({ platform })[1],
      {
        platform,
        environment: {},
      },
    );
    expect(statuses.find(({ client }) => client === "cursor")).toMatchObject({
      state: platform === "win32" ? "invalid" : "aligned",
    });
  },
);

it.skipIf(process.platform !== "win32").concurrent.for([
  {
    key: "rea_analysis_provider",
    override: "REA_ANALYSIS_PROVIDER",
    value: "ghidra",
    duplicate: false,
  },
  { key: "true", override: "TRUE", value: "chosen", duplicate: false },
  { key: '"true"', override: "true", value: "chosen", duplicate: true },
  {
    key: "rea_analysis_provider",
    override: "REA_ANALYSIS_PROVIDER",
    value: "ghidra",
    duplicate: true,
  },
])(
  "preserves DSH scalar-key identity and comments when replacing $key",
  async ({ key, override, value, duplicate }, { onTestFinished }) => {
    const root = await createTestTempDirectory(
      "rea-dsh-alias-comments-",
      onTestFinished,
    );
    const configPath = join(root, "cordis.patch.yml");
    const source = `- insert:\n    - id: rea-mcp\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: rea\n        transport: stdio\n        command: old-rea\n        args: [mcp]\n        env:\n          # retain preceding rationale\n          ${key}: "hopper" # retain inline rationale\n${duplicate ? `          ${override}: "ghidra" # retain winning rationale\n` : ""}          CUSTOM: !!js caller.custom\n`;
    await writeFile(configPath, source);
    const client = {
      name: "dsh",
      registrationProfile: supportedClientRegistrationProfile("dsh"),
      format: "dsh",
      configPath,
    } as const;
    const result = await configureClientConfiguration(
      client,
      { [override]: value },
      staleOwnedCommand,
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: "configured",
    });
    const text = await readFile(configPath, "utf8");
    expect(text).toContain("# retain preceding rationale");
    expect(text).toContain("# retain inline rationale");
    if (duplicate) expect(text).toContain("# retain winning rationale");
    expect(text).toContain("!!js caller.custom");
    const env = clientRegistrationEnvironmentDetails(
      expectResultValue(parseClientConfiguration(text, "dsh")),
      undefined,
      HOST_PLATFORM.platform,
    );
    if (!env.ok) throw env.error;
    expect(env.value.values).toHaveProperty(override, value);
    expect(
      Object.keys(env.value.values).filter(
        (name) => name.toUpperCase() === override.toUpperCase(),
      ),
    ).toEqual([override]);
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(source);
    expect(
      await configureClientConfiguration(
        client,
        { [override]: value },
        staleOwnedCommand,
      ),
    ).toEqual({ status: "unchanged" });
  },
);

it("preserves a lowercase explicit Kimi schema profile instead of inserting a conflicting default", async () => {
  const home = await createTestTempDirectory("rea-kimi-case-");
  await mkdir(join(home, ".kimi-code"));
  const configPath = join(home, ".kimi-code/mcp.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        rea: {
          command: staleOwnedCommand[0],
          args: staleOwnedCommand.slice(1),
          env: { rea_mcp_input_schema_profile: "compact" },
        },
      },
    }),
  );
  const client = {
    name: "kimi",
    registrationProfile: supportedClientRegistrationProfile("kimi"),
    format: "kimi",
    configPath,
  } as const;
  const command = currentClientRegistrationCommand();
  expect(await configureClientConfiguration(client, {}, command)).toMatchObject(
    { status: "configured" },
  );
  const parsed = expectResultValue(
    parseClientConfiguration(await readFile(configPath, "utf8"), "kimi"),
  );
  expect(effectiveClientServer(parsed, "rea")).toHaveProperty("env", {
    rea_mcp_input_schema_profile: "compact",
  });
  const statuses = await readClientRegistrationStatuses(home, command[1], {
    platform: HOST_PLATFORM.platform,
    environment: {},
  });
  expect(statuses.find(({ client }) => client === "kimi")).toMatchObject({
    state: "aligned",
  });
});

it
  .skipIf(process.platform !== "win32")
  .each(["hopper", "!!js caller.provider"])(
  "replaces a Windows DSH environment alias without evaluating %s",
  async (stored) => {
    const root = await createTestTempDirectory("rea-dsh-case-");
    const configPath = join(root, "cordis.patch.yml");
    const source = `- insert:\n    - id: rea-mcp\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: rea\n        transport: stdio\n        command: old-rea\n        args: [mcp]\n        env:\n          rea_analysis_provider: ${stored}\n          CUSTOM: !!js caller.custom\n`;
    await writeFile(configPath, source);
    const client = {
      name: "dsh",
      registrationProfile: supportedClientRegistrationProfile("dsh"),
      format: "dsh",
      configPath,
    } as const;
    const overrides = { REA_ANALYSIS_PROVIDER: "ghidra" };
    const configured = await configureClientConfiguration(
      client,
      overrides,
      staleOwnedCommand,
    );
    expect(configured, JSON.stringify(configured)).toMatchObject({
      status: "configured",
    });
    const text = await readFile(configPath, "utf8");
    expect(text).not.toContain("rea_analysis_provider:");
    expect(text).toContain("REA_ANALYSIS_PROVIDER: ghidra");
    expect(text).toContain("!!js caller.custom");
    const details = clientRegistrationEnvironmentDetails(
      expectResultValue(parseClientConfiguration(text, "dsh")),
      undefined,
      HOST_PLATFORM.platform,
    );
    if (!details.ok) throw details.error;
    expect(details.value.timeoutInputs?.analysisProvider).toBe("ghidra");
    expect(
      await configureClientConfiguration(client, overrides, staleOwnedCommand),
    ).toEqual({ status: "unchanged" });
  },
);

it.skipIf(process.platform !== "win32").each([
  {
    existing: { rea_analysis_provider: "hopper" },
    overrides: { REA_ANALYSIS_PROVIDER: "ghidra" },
    expected: "ghidra",
  },
  {
    existing: { REA_ANALYSIS_PROVIDER: "ghidra" },
    overrides: { rea_analysis_provider: "hopper" },
    expected: "hopper",
  },
])(
  "keeps Windows override precedence consistent with the launched environment: $expected",
  ({ existing, overrides, expected }) => {
    const parsed = expectResultValue(
      parseClientConfiguration(
        JSON.stringify({
          mcpServers: {
            rea: {
              command: "npx",
              args: ["-y", "rea-agents@6.6.0", "mcp"],
              env: existing,
            },
          },
        }),
        "json",
      ),
    );
    const result = clientRegistrationEnvironmentDetails(
      parsed,
      undefined,
      HOST_PLATFORM.platform,
      overrides,
    );
    if (!result.ok) throw result.error;
    expect(result.value.timeoutInputs?.analysisProvider).toBe(expected);
    expect(
      snapshotEnvironment(result.value.values, process.platform)
        .REA_ANALYSIS_PROVIDER,
    ).toBe(expected);
    expect(Object.keys(result.value.values)).toHaveLength(1);
    const child = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(process.env.REA_ANALYSIS_PROVIDER ?? '')"],
      {
        env: result.value.values,
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe(expected);
  },
);

it.skipIf(process.platform !== "win32")(
  "rejects invalid lowercase known settings before writing a Windows registration",
  async () => {
    const root = await createTestTempDirectory(
      "rea-invalid-lowercase-environment-",
    );
    const configPath = join(root, "config.json");
    const original = JSON.stringify({
      mcpServers: {
        rea: {
          command: "npx",
          args: ["-y", "rea-agents@6.6.0", "mcp"],
          env: { rea_analysis_provider: "invalid provider" },
        },
      },
    });
    await writeFile(configPath, original);
    const result = await configureClientConfiguration(
      cursorJsonClient(configPath),
      {},
      staleOwnedCommand,
    );
    expect(result).toMatchObject({ status: "failed" });
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(access(`${configPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.concurrent.for([
  ["cursor", "json", "mcpServers", "env"],
  ["codex", "toml", "mcp_servers", "env"],
  ["opencode", "opencode", "mcp", "environment"],
  ["hermes", "hermes", "mcp_servers", "env"],
] as const)(
  "preserves %s server environment through command and provider updates",
  async ([name, format, serversKey, environmentKey], { onTestFinished }) => {
    const root = await createTestTempDirectory(
      "rea-setup-environment-",
      onTestFinished,
    );
    const configPath = join(root, "config");
    const client = {
      name,
      registrationProfile: supportedClientRegistrationProfile(name),
      format,
      configPath,
    };
    const custom = {
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "off",
      REA_MCP_MAX_RESPONSE_BYTES: "33554432",
      REA_BROWSER_EXECUTABLE: join(root, "custom-browser"),
      GHIDRA_INSTALL_DIR: join(root, "old-ghidra"),
      HOPPER_LOADER_ARGS_JSON: '["", "--loader", "Mach-O"]',
      REA_REFERENCE_SECRET_PATTERNS_JSON: '["*.private", "local/**"]',
      REA_GHIDRA_LANGUAGE_ID: "x86:LE:32:default",
      REA_GHIDRA_COMPILER_SPEC_ID: "borlandcpp",
      CALLER_SETTING: "preserve exactly = caller value",
      ["__proto__"]: "caller prototype setting",
      constructor: "caller constructor setting",
      toString: "caller string setting",
    };
    const serialized = serializeClientConfiguration(
      {
        ["__proto__"]: { caller: "retain root value" },
        [serversKey]: {
          rea: clientRegistrationEntry(format, staleOwnedCommand, custom),
          other: clientRegistrationEntry(format, ["other"], { OTHER: "keep" }),
          ["__proto__"]: clientRegistrationEntry(format, ["peer"], {}),
        },
      },
      format,
    );
    if (!serialized.ok) throw new Error("fixture serialization failed");
    const original = serialized.value;
    const originalParsed = expectResultValue(
      parseClientConfiguration(original, format),
    );
    await writeFile(configPath, original);
    const providers = { GHIDRA_INSTALL_DIR: join(root, "new-ghidra") };
    const command = staleOwnedCommand;
    expect(
      await inspectClientConfiguration(client, providers, command),
    ).toMatchObject({ status: "update" });
    expect(
      await configureClientConfiguration(client, providers, command),
    ).toMatchObject({ status: "configured" });
    const configured = await readFile(configPath, "utf8");
    const parsed = expectResultValue(
      parseClientConfiguration(configured, format),
    );
    expect(Object.hasOwn(parsed.document, "__proto__")).toBe(true);
    expect(parsed.document["__proto__"]).toEqual({
      caller: "retain root value",
    });
    expect(Object.hasOwn(parsed.servers, "__proto__")).toBe(true);
    expect(effectiveClientServer(parsed, "__proto__")).toEqual(
      effectiveClientServer(originalParsed, "__proto__"),
    );
    expect(effectiveClientServer(parsed, "rea")).toHaveProperty(
      environmentKey,
      { ...custom, ...providers },
    );
    expect(effectiveClientServer(parsed, "other")).toEqual(
      effectiveClientServer(originalParsed, "other"),
    );
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(original);
    expect(await clientConfigurationAligned(client, providers, command)).toBe(
      true,
    );
    expect(
      await inspectClientConfiguration(client, providers, command),
    ).toEqual({ status: "already_current" });
    expect(
      await configureClientConfiguration(client, providers, command),
    ).toEqual({ status: "unchanged" });
    expect(await readFile(configPath, "utf8")).toBe(configured);
  },
);

it.each(["linux", "win32"] as const)(
  "retains every literal Cordis environment key for %s",
  (platform) => {
    const source = `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: rea
        args: [mcp]
        env:
          "__proto__": selected
          constructor: caller
          CUSTOM: !!js caller.custom
`;
    const details = clientRegistrationEnvironmentDetails(
      expectResultValue(parseClientConfiguration(source, "dsh")),
      undefined,
      platform,
      {},
      "effective",
    );
    if (!details.ok) throw details.error;
    expect(Object.entries(details.value.values)).toEqual([
      ["__proto__", "selected"],
      ["constructor", "caller"],
    ]);
    expect(details.value.unresolvedSettings).toEqual(new Set(["CUSTOM"]));
    expect(details.value.timeoutInputs?.analysisProvider).toBe("auto");
  },
);

it("retains an unresolved JEB endpoint expression until a selected literal replaces it", async () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          REA_JEB_MCP_URL: !!js caller.endpoint
`,
      "dsh",
    ),
  );
  const unresolved = await clientRegistrationEnvironmentDetailsWithBudget(
    parsed,
    undefined,
    {},
    "effective",
    undefined,
    HOST_PLATFORM.platform,
  );
  if (!unresolved.ok) throw unresolved.error;
  expect(unresolved.value.unresolvedSettings).toEqual(
    new Set(["REA_JEB_MCP_URL"]),
  );
  const endpoint = "http://127.0.0.1:8426/mcp/";
  const selected = clientRegistrationEnvironmentDetails(
    parsed,
    undefined,
    HOST_PLATFORM.platform,
    {
      REA_JEB_MCP_URL: endpoint,
    },
  );
  if (!selected.ok) throw selected.error;
  expect(selected.value.values.REA_JEB_MCP_URL).toBe(endpoint);
  expect(selected.value.unresolvedSettings.size).toBe(0);
});

it.each(
  [
    "REA_ANALYSIS_PROVIDER",
    "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
    "REA_GHIDRA_STARTUP_TIMEOUT_MS",
    "REA_HOPPER_STARTUP_TIMEOUT_MS",
    "REA_JEB_MCP_TIMEOUT_MS",
  ].flatMap((setting) =>
    (["linux", "win32"] as const).map((platform) => ({ setting, platform })),
  ),
)(
  "keeps expression-backed $setting unknown on $platform when deriving timeout guidance",
  async ({ setting, platform }) => {
    const parsed = expectResultValue(
      parseClientConfiguration(
        `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          ${platform === "win32" ? setting.toLowerCase() : setting}: !!js caller.setting
          CALLER_SETTING: retained
`,
        "dsh",
      ),
    );
    const values = clientRegistrationEnvironment(
      parsed,
      undefined,
      platform,
      {},
      "effective",
    );
    expect(values).toMatchObject({
      ok: true,
      value: { CALLER_SETTING: "retained" },
    });
    const details = clientRegistrationEnvironmentDetails(
      parsed,
      undefined,
      platform,
      {},
      "effective",
    );
    if (!details.ok) throw details.error;
    expect(details.value.values).toEqual({ CALLER_SETTING: "retained" });
    expect(details.value.unresolvedSettings).toEqual(new Set([setting]));
    expect(details.value.timeoutInputs).toBeUndefined();
    let resolved = false;
    const budget = await clientRegistrationEnvironmentDetailsWithBudget(
      parsed,
      undefined,
      {},
      "effective",
      async () => {
        resolved = true;
        return ok(17);
      },
      platform,
    );
    expect(budget).toMatchObject({
      ok: false,
      error: { settings: [{ setting }] },
    });
    expect(resolved).toBe(false);
    const overridden = clientRegistrationEnvironmentDetails(
      parsed,
      undefined,
      platform,
      {
        [setting]: setting === "REA_ANALYSIS_PROVIDER" ? "ghidra" : "17000",
      },
      "effective",
    );
    if (!overridden.ok) throw overridden.error;
    expect(overridden.value.unresolvedSettings.size).toBe(0);
    const defaults = {
      analysisProvider: "auto",
      ghidraStartupTimeoutMs: 330_000,
      hopperStartupTimeoutMs: 120_000,
    };
    expect(overridden.value.timeoutInputs).toEqual(
      {
        REA_ANALYSIS_PROVIDER: { ...defaults, analysisProvider: "ghidra" },
        REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: {
          ...defaults,
          ghidraDecompileTimeoutMs: 17_000_000,
        },
        REA_GHIDRA_STARTUP_TIMEOUT_MS: {
          ...defaults,
          ghidraStartupTimeoutMs: 17_000,
        },
        REA_HOPPER_STARTUP_TIMEOUT_MS: {
          ...defaults,
          hopperStartupTimeoutMs: 17_000,
        },
        REA_JEB_MCP_TIMEOUT_MS: { ...defaults, jebMcpTimeoutMs: 17_000 },
      }[setting],
    );
  },
);

it("retains an unknown companion while deriving unrelated literal timeout facts", () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          REA_GHIDRA_LANGUAGE_ID: !!js caller.language
          REA_GHIDRA_COMPILER_SPEC_ID: borlandcpp
          REA_GHIDRA_STARTUP_TIMEOUT_MS: "17000"
`,
      "dsh",
    ),
  );
  const details = clientRegistrationEnvironmentDetails(
    parsed,
    undefined,
    HOST_PLATFORM.platform,
  );
  if (!details.ok) throw details.error;
  expect(details.value.unresolvedSettings).toEqual(
    new Set(["REA_GHIDRA_LANGUAGE_ID"]),
  );
  expect(details.value.timeoutInputs?.ghidraStartupTimeoutMs).toBe(17000);
});

it("does not resolve a provider budget from an expression omitted from literal values", async () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          REA_ANALYSIS_PROVIDER: ida
          REA_IDA_MCP_CONFIG: !!js caller.idaConfig
`,
      "dsh",
    ),
  );
  const observations: string[] = [];
  const resolveBudget = async (
    provider: string,
    environment: Readonly<Record<string, string>>,
  ) => {
    observations.push(provider, environment.REA_IDA_MCP_CONFIG ?? "missing");
    return ok(17);
  };
  expect(
    await clientRegistrationEnvironmentDetailsWithBudget(
      parsed,
      undefined,
      {},
      "effective",
      undefined,
      HOST_PLATFORM.platform,
    ),
  ).toMatchObject({
    ok: true,
    value: { timeoutInputs: { analysisProvider: "ida" } },
  });
  expect(
    await clientRegistrationEnvironmentDetailsWithBudget(
      parsed,
      undefined,
      {},
      "effective",
      resolveBudget,
      HOST_PLATFORM.platform,
    ),
  ).toMatchObject({
    ok: false,
    error: { settings: [{ setting: "REA_IDA_MCP_CONFIG" }] },
  });
  expect(observations).toEqual([]);
  const resolved = await clientRegistrationEnvironmentDetailsWithBudget(
    parsed,
    undefined,
    { REA_IDA_MCP_CONFIG: "/selected/ida.json/" },
    "effective",
    resolveBudget,
    HOST_PLATFORM.platform,
  );
  expect(resolved).toMatchObject({
    ok: true,
    value: { timeoutInputs: { providerRequestTimeoutMs: 17 } },
  });
  expect(observations).toEqual(["ida", "/selected/ida.json/"]);
});

it("does not hide an invalid JEB endpoint in an untouched configuration layer", async () => {
  const root = await createTestTempDirectory("rea-jeb-layer-validation-");
  const lower = join(root, "lower.json");
  const configPath = join(root, "opencode.json");
  const bad = JSON.stringify({
    mcp: {
      rea: clientRegistrationEntry("opencode", staleOwnedCommand, {
        REA_JEB_MCP_URL: "https://example.com/mcp",
      }),
    },
  });
  await writeFile(lower, bad);
  await writeFile(configPath, "{}\n");
  const client = {
    name: "opencode",
    registrationProfile: supportedClientRegistrationProfile("opencode"),
    format: "opencode",
    configPath,
    configPaths: [lower, configPath],
  } as const;
  const selected = { REA_JEB_MCP_URL: "http://127.0.0.1:8426/mcp" };
  expect(
    await inspectClientConfiguration(client, selected, staleOwnedCommand),
  ).toMatchObject({
    status: "invalid",
    remediation: expect.stringContaining(lower),
  });
  expect(
    await configureClientConfiguration(client, selected, staleOwnedCommand),
  ).toEqual({
    status: "failed",
    reason: "readback",
  });
  expect(await readFile(lower, "utf8")).toBe(bad);
  expect(await readFile(configPath, "utf8")).toBe("{}\n");
});

it("preserves OpenCode environment and policy tokens during migration to the native server table", async () => {
  const root = await createTestTempDirectory("rea-opencode-environment-");
  const configPath = join(root, "opencode.jsonc");
  const client = {
    name: "opencode",
    registrationProfile: supportedClientRegistrationProfile("opencode"),
    format: "opencode",
    configPath,
  } as const;
  const custom = { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" };
  const original = `{"mcp":{"rea":{
    "type":"local","command":${JSON.stringify(staleOwnedCommand)},"enabled":true,
    "environment":${JSON.stringify(custom)},
    "future_policy":{/* local preference */"id":9007199254740993}
  },"servers":{"other":{"type":"local","command":["other"],"disabled":false}}}}`;
  await writeFile(configPath, original);
  expect(
    await configureClientConfiguration(client, {}, staleOwnedCommand),
  ).toMatchObject({ status: "configured" });
  const migrated = await readFile(configPath, "utf8");
  expect(migrated).toContain("9007199254740993");
  expect(migrated).toContain("/* local preference */");
  expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(original);
  const parsed = expectResultValue(
    parseClientConfiguration(migrated, "opencode"),
  );
  expect(parsed.legacyServers).toEqual({});
  expect(parsed.servers.rea).toEqual({
    ...clientRegistrationEntry("opencode_v2", staleOwnedCommand, custom),
    future_policy: { id: expect.any(Number) },
  });
  expect(parsed.servers.other).toEqual({
    type: "local",
    command: ["other"],
    disabled: false,
  });
  expect(
    await configureClientConfiguration(client, {}, staleOwnedCommand),
  ).toEqual({ status: "unchanged" });
});

const registrationWithEnvironment = (env: unknown): string =>
  JSON.stringify({
    mcpServers: {
      rea: { command: "npx", args: ["-y", "rea-agents@6.6.0", "mcp"], env },
    },
  });

it.each([
  [
    "non-string member",
    { REA_MCP_INPUT_SCHEMA_PROFILE: "compact", PORT: 8080 },
    "env.PORT",
  ],
  [
    "boolean member",
    { REA_MCP_INPUT_SCHEMA_PROFILE: "compact", FLAG: true },
    "env.FLAG",
  ],
  [
    "null member",
    { REA_MCP_INPUT_SCHEMA_PROFILE: "compact", VALUE: null },
    "env.VALUE",
  ],
  ["string", "not-a-map", "env"],
  ["null map", null, "env"],
  [
    "empty profile",
    { REA_MCP_INPUT_SCHEMA_PROFILE: "" },
    "REA_MCP_INPUT_SCHEMA_PROFILE",
  ],
  [
    "empty output profile",
    { REA_MCP_OUTPUT_SCHEMA_PROFILE: "" },
    "REA_MCP_OUTPUT_SCHEMA_PROFILE",
  ],
  [
    "invalid output profile",
    { REA_MCP_OUTPUT_SCHEMA_PROFILE: "bogus" },
    "REA_MCP_OUTPUT_SCHEMA_PROFILE",
  ],
  [
    "invalid response budget",
    { REA_MCP_MAX_RESPONSE_BYTES: "1" },
    "REA_MCP_MAX_RESPONSE_BYTES",
  ],
  [
    "regex matching deadline of zero",
    { REA_REGEX_MATCHING_DEADLINE_MS: "0" },
    "REA_REGEX_MATCHING_DEADLINE_MS",
  ],
  [
    "capture decoder heap below its floor",
    { REA_CAPTURE_DECODER_OLD_GENERATION_MIB: "7" },
    "REA_CAPTURE_DECODER_OLD_GENERATION_MIB",
  ],
  [
    "regex worker heap request below its floor",
    { REA_REGEX_WORKER_HEAP_REQUEST_MIB: "6" },
    "REA_REGEX_WORKER_HEAP_REQUEST_MIB",
  ],
  [
    "bridge request ceiling below its floor",
    { REA_BRIDGE_MAX_REQUEST_BYTES: "7463" },
    "REA_BRIDGE_MAX_REQUEST_BYTES",
  ],
  [
    "bridge request ceiling above its maximum",
    { REA_BRIDGE_MAX_REQUEST_BYTES: "536870888" },
    "REA_BRIDGE_MAX_REQUEST_BYTES",
  ],
  [
    "MCP initialize budget of zero",
    { REA_MCP_INITIALIZE_BUDGET_MS: "0" },
    "REA_MCP_INITIALIZE_BUDGET_MS",
  ],
  [
    "MCP tools/list budget above its maximum",
    { REA_MCP_TOOLS_LIST_BUDGET_MS: "2147483648" },
    "REA_MCP_TOOLS_LIST_BUDGET_MS",
  ],
  [
    "MCP first-catalog budget with a leading zero",
    { REA_MCP_FIRST_CATALOG_BUDGET_MS: "020000" },
    "REA_MCP_FIRST_CATALOG_BUDGET_MS",
  ],
  [
    "MCP doctor deadline that is not decimal",
    { REA_MCP_DOCTOR_DEADLINE_MS: "30_000" },
    "REA_MCP_DOCTOR_DEADLINE_MS",
  ],
  [
    "malformed loader JSON",
    { HOPPER_LOADER_ARGS_JSON: "{" },
    "HOPPER_LOADER_ARGS_JSON",
  ],
  [
    "non-array loader JSON",
    { HOPPER_LOADER_ARGS_JSON: "{}" },
    "HOPPER_LOADER_ARGS_JSON",
  ],
  [
    "NUL loader argument",
    { HOPPER_LOADER_ARGS_JSON: JSON.stringify(["a\0b"]) },
    "HOPPER_LOADER_ARGS_JSON",
  ],
  [
    "malformed exclusion JSON",
    { REA_REFERENCE_SECRET_PATTERNS_JSON: "{" },
    "REA_REFERENCE_SECRET_PATTERNS_JSON",
  ],
  [
    "empty exclusion pattern",
    { REA_REFERENCE_SECRET_PATTERNS_JSON: '[""]' },
    "REA_REFERENCE_SECRET_PATTERNS_JSON",
  ],
  [
    "Windows ChangeTime drift window of zero",
    { REA_WINDOWS_CHANGE_TIME_DRIFT_MS: "0" },
    "REA_WINDOWS_CHANGE_TIME_DRIFT_MS",
  ],
  [
    "Windows ChangeTime poll that is not decimal",
    { REA_WINDOWS_CHANGE_TIME_SETTLE_POLL_MS: "1e2" },
    "REA_WINDOWS_CHANGE_TIME_SETTLE_POLL_MS",
  ],
  [
    "Windows ChangeTime poll budget above its maximum",
    { REA_WINDOWS_CHANGE_TIME_SETTLE_MAX_POLLS: "1001" },
    "REA_WINDOWS_CHANGE_TIME_SETTLE_MAX_POLLS",
  ],
] as const)(
  "identifies the malformed registration setting for %s",
  (_name, env, setting) => {
    const parsed = expectResultValue(
      parseClientConfiguration(registrationWithEnvironment(env), "json"),
    );
    expect(
      clientRegistrationEnvironmentDetails(
        parsed,
        undefined,
        HOST_PLATFORM.platform,
      ),
    ).toMatchObject({
      ok: false,
      error: { settings: [{ setting }] },
    });
  },
);

it.concurrent.for([
  ["non-string own key", { ["__proto__"]: 123 }, "env.__proto__"],
  [
    "environment name containing an equals delimiter",
    { "CALLER=SETTING": "value" },
    "CALLER=SETTING",
  ],
  ["NUL value", { CALLER_SETTING: "callerValue\0value" }, "NUL"],
  ["NUL name", { "CALLER\0SETTING": "callerValue" }, "NUL"],
  ["array", [], "env"],
  [
    "invalid profile",
    { REA_MCP_INPUT_SCHEMA_PROFILE: "bogus" },
    "REA_MCP_INPUT_SCHEMA_PROFILE",
  ],
  [
    "ASAR header admission above its maximum",
    { REA_ASAR_MAX_HEADER_BYTES: "268435457" },
    "REA_ASAR_MAX_HEADER_BYTES",
  ],
  [
    "unpaired compiler specification",
    { REA_GHIDRA_COMPILER_SPEC_ID: "borlandcpp" },
    "REA_GHIDRA_COMPILER_SPEC_ID",
  ],
] as const)(
  "refuses %s before changing the configuration",
  async ([, env, setting], { onTestFinished }) => {
    const home = await createTestTempDirectory(
      "rea-invalid-environment-",
      onTestFinished,
    );
    const directory = join(home, ".cursor");
    const configPath = join(directory, "mcp.json");
    await mkdir(directory);
    const original = registrationWithEnvironment(env);
    await writeFile(configPath, original);
    const client = cursorJsonClient(configPath);
    expect(
      await inspectClientConfiguration(client, {}, staleOwnedCommand),
    ).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining(setting),
    });
    expect(
      await configureClientConfiguration(client, {}, staleOwnedCommand),
    ).toEqual({ status: "failed", reason: "readback" });
    expect(
      await clientConfigurationAligned(client, {}, staleOwnedCommand),
    ).toBe(false);
    const statuses = await readClientRegistrationStatuses(home, "rea", {
      platform: HOST_PLATFORM.platform,
      environment: {},
    });
    expect(statuses.find(({ client }) => client === "cursor")).toMatchObject({
      state: "invalid",
      remediation: expect.stringContaining(setting),
    });
    expect(JSON.stringify(statuses)).not.toContain("callerValue");
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(access(`${configPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("refuses an unidentified launch command before creating a client configuration", async () => {
  const home = await createTestTempDirectory("rea-registration-unidentified-");
  const configPath = join(home, "missing", "mcp.json");
  const result = await configureClientConfiguration(
    {
      name: "claude_code",
      registrationProfile: supportedClientRegistrationProfile("claude_code"),
      configPath,
      format: "json",
    },
    {},
    [],
  );
  expect(result).toMatchObject({
    status: "failed",
    reason: "registration_ownership",
  });
  await expect(access(join(home, "missing"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("treats a variable-expanding client's recorded expression as unresolved", () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      JSON.stringify({
        mcpServers: {
          rea: {
            command: "npx",
            args: ["-y", "rea-agents@6.6.0", "mcp"],
            env: { PATH: "${PATH}:/opt/jdk/bin", JAVA_HOME: "/opt/jdk" },
          },
        },
      }),
      "json",
    ),
  );
  const qwen = clientRegistrationEnvironmentDetails(
    parsed,
    {
      name: "qwen_code",
      registrationProfile: supportedClientRegistrationProfile("qwen_code"),
    },
    HOST_PLATFORM.platform,
  );
  if (!qwen.ok) throw qwen.error;
  expect(qwen.value.unresolvedSettings).toEqual(new Set(["PATH"]));
  expect(qwen.value.values.PATH).toBe("${PATH}:/opt/jdk/bin");

  const cursor = clientRegistrationEnvironmentDetails(
    parsed,
    {
      name: "cursor",
      registrationProfile: supportedClientRegistrationProfile("cursor"),
    },
    HOST_PLATFORM.platform,
  );
  if (!cursor.ok) throw cursor.error;
  expect(cursor.value.unresolvedSettings).toEqual(new Set());
  expect(cursor.value.values.PATH).toBe("${PATH}:/opt/jdk/bin");
});

it("keeps a typed Qwen setting unresolved without discarding its recorded expression", () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      JSON.stringify({
        mcpServers: {
          rea: {
            command: "npx",
            args: ["-y", "rea-agents@6.6.0", "mcp"],
            env: { REA_GHIDRA_STARTUP_TIMEOUT_MS: "${JOBS}" },
          },
        },
      }),
      "json",
    ),
  );
  const details = clientRegistrationEnvironmentDetails(
    parsed,
    {
      name: "qwen_code",
      registrationProfile: supportedClientRegistrationProfile("qwen_code"),
    },
    HOST_PLATFORM.platform,
  );
  expect(details.ok).toBe(true);
  if (!details.ok) return;
  expect(details.value.values.REA_GHIDRA_STARTUP_TIMEOUT_MS).toBe("${JOBS}");
  expect(details.value.unresolvedSettings).toEqual(
    new Set(["REA_GHIDRA_STARTUP_TIMEOUT_MS"]),
  );
});

it("keeps a differently cased Qwen expression unresolved on Windows", () => {
  const parsed = expectResultValue(
    parseClientConfiguration(
      JSON.stringify({
        mcpServers: {
          rea: {
            command: "npx",
            args: ["-y", "rea-agents@6.6.0", "mcp"],
            env: { rea_ghidra_startup_timeout_ms: "${JOBS}" },
          },
        },
      }),
      "json",
    ),
  );
  const details = clientRegistrationEnvironmentDetails(
    parsed,
    {
      name: "qwen_code",
      registrationProfile: supportedClientRegistrationProfile("qwen_code"),
    },
    "win32",
    {},
    "fragment",
  );
  if (!details.ok) throw details.error;
  expect(details.value.unresolvedSettings).toEqual(
    new Set(["REA_GHIDRA_STARTUP_TIMEOUT_MS"]),
  );
  expect(details.value.timeoutInputs).toBeUndefined();
  expect(details.value.values.rea_ghidra_startup_timeout_ms).toBe("${JOBS}");
});

it.each([
  ["cline", "selected"],
  ["cline", 42],
  ["cursor", 42],
] as const)(
  "reads only the profile-selected %s environment with nested value %j",
  (name, value) => {
    const parsed = expectResultValue(
      parseClientConfiguration(
        JSON.stringify({
          mcpServers: {
            rea: {
              command: "outer",
              env: { SELECTED: "outer" },
              transport: {
                type: "stdio",
                command: "nested",
                env: { SELECTED: value },
              },
            },
          },
        }),
        "json",
      ),
    );
    const details = clientRegistrationEnvironmentDetails(
      parsed,
      {
        name,
        registrationProfile: supportedClientRegistrationProfile(name),
      },
      HOST_PLATFORM.platform,
    );
    if (name === "cline" && typeof value !== "string") {
      expect(details).toMatchObject({
        ok: false,
        error: { settings: [{ setting: "transport.env.SELECTED" }] },
      });
    } else {
      expect(details).toMatchObject({
        ok: true,
        value: { values: { SELECTED: name === "cline" ? value : "outer" } },
      });
    }
  },
);

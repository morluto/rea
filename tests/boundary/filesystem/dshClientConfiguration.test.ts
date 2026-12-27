import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isNode,
  isSeq,
  parseDocument,
  parse as parseYaml,
  stringify as stringifyYaml,
} from "yaml";

import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { DshCordisDocument } from "../../../src/application/DshCordisPatch.js";
import { ok } from "../../../src/domain/result.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import {
  clientSkillDirectories,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

const command = currentClientRegistrationCommand({
  platform: process.platform,
});

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

it("normalizes DSH expression identity on Windows and accepts a literal alias override", () => {
  const document = new DshCordisDocument(`- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        env:
          rea_ghidra_startup_timeout_ms: !!js process.env.STARTUP
          caller_value: keep
`);
  const selected = document.environment({}, "effective", "win32");
  expect(selected.ok).toBe(true);
  if (!selected.ok) throw selected.error;
  expect([...selected.value.unresolvedSettings]).toEqual([
    "REA_GHIDRA_STARTUP_TIMEOUT_MS",
  ]);
  expect(selected.value.values).toEqual({ caller_value: "keep" });

  const overridden = document.environment(
    { REA_GHIDRA_STARTUP_TIMEOUT_MS: "45000" },
    "effective",
    "win32",
  );
  expect(overridden.ok).toBe(true);
  if (!overridden.ok) throw overridden.error;
  expect([...overridden.value.unresolvedSettings]).toEqual([]);
  expect(overridden.value.values).toEqual({
    caller_value: "keep",
    REA_GHIDRA_STARTUP_TIMEOUT_MS: "45000",
  });
});

const dshClient = (
  env: Parameters<typeof supportedClients>[2],
  platform: NodeJS.Platform = "linux",
) =>
  supportedClients(resolve("/home/a"), platform, env).find(
    ({ name }) => name === "dsh",
  );

describe("DeepSeek Harness configuration paths", () => {
  it.each([
    [undefined, ".dsh", ".agents", "shared"],
    ["", ".dsh", ".agents", "shared"],
    [" \t ", ".dsh", ".agents", "shared"],
    ["~", "", "", "dsh"],
    ["~/selected home", "selected home", "selected home", "dsh"],
    ["~\\selected home", "selected home", "selected home", "dsh"],
  ] as const)(
    "resolves Harness and agents roots for %j",
    (override, dshRoot, agentsRoot, client) => {
      const home = resolve("/home/a");
      const environment = { DSH_HOME: override, DSH_AGENTS_HOME: override };
      expect(
        supportedClients(home, process.platform, environment).find(
          ({ name }) => name === "dsh",
        ),
      ).toMatchObject({
        configPath: join(home, dshRoot, "cordis.patch.yml"),
        markerPath: join(home, dshRoot),
      });
      expect(
        clientSkillDirectories(
          home,
          ["dsh"],
          environment,
          HOST_PLATFORM.platform,
        ).directories,
      ).toEqual([{ client, directory: join(home, agentsRoot, "skills") }]);
    },
  );

  it.each(["relative home", "  literal home  ", "~someone"])(
    "resolves a literal root %j relative to cwd without trimming it",
    (override) => {
      const home = resolve("/home/a");
      const root = resolve(override);
      const environment = { DSH_HOME: override, DSH_AGENTS_HOME: override };
      expect(
        supportedClients(home, process.platform, environment).find(
          ({ name }) => name === "dsh",
        ),
      ).toMatchObject({
        configPath: join(root, "cordis.patch.yml"),
        markerPath: root,
      });
      expect(
        clientSkillDirectories(
          home,
          ["dsh"],
          environment,
          HOST_PLATFORM.platform,
        ).directories,
      ).toEqual([{ client: "dsh", directory: join(root, "skills") }]);
    },
  );

  it("resolves the home Cordis patch under the Harness home", () => {
    expect(dshClient({})).toMatchObject({
      name: "dsh",
      displayName: "DeepSeek Harness",
      configPath: resolve("/home/a", ".dsh", "cordis.patch.yml"),
      markerPath: resolve("/home/a", ".dsh"),
      format: "dsh",
    });
    expect(dshClient({ DSH_HOME: "/custom/harness" })?.configPath).toBe(
      resolve("/custom/harness", "cordis.patch.yml"),
    );
    expect(
      clientSkillDirectories(
        join("/home/a"),
        ["dsh"],
        {
          DSH_AGENTS_HOME: "/custom/agents",
        },
        HOST_PLATFORM.platform,
      ).directories,
    ).toEqual([
      { client: "dsh", directory: resolve("/custom/agents", "skills") },
    ]);
  });
});

const harnessClient = async () => {
  const home = await createTestTempDirectory("rea-dsh-");
  const client = supportedClients(home, process.platform, {}).find(
    ({ name }) => name === "dsh",
  );
  if (client?.markerPath === undefined)
    throw new Error("missing DeepSeek Harness client");
  await mkdir(client.markerPath, { recursive: true });
  const file = clientConfigurationFile(home, client, command);
  return {
    ...file,
    writeRows: (rows: readonly unknown[]) => file.write(stringifyYaml(rows)),
    setup: async (environment?: Readonly<Record<string, string>>) =>
      (await file.setup(environment)).status,
    uninstall: async () => (await file.uninstall()).status,
  };
};

describe("DeepSeek Harness Cordis patch registration", () => {
  it("appends one REA registration beside caller YAML and backs up the original bytes", async () => {
    const { write, read, readBackup, setup, uninstall } = await harnessClient();
    const caller = {
      id: "user-tool",
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: "other",
        transport: "stdio",
        command: "other-server",
      },
    };
    const initial =
      "# Harness home patch\n" +
      stringifyYaml([{ insert: [caller] }]) +
      `- insert:
    - id: caller-options
      name: caller-plugin
      config: !!js callerPluginConfig
    - id: caller-group
      name: "@deepseek-ai/cordis-plugin-group"
      group: !!js callerGroupEnabled
      config:
        - id: caller-peer
          name: caller-plugin
          config:
            prompt: |- # optional prompt
            template: "Always answer in Chinese.\\n \\nPreserve user preferences."
            expression: !!js >- # optional expression
`;
    await write(initial);
    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("# Harness home patch");
    expect(text).toContain("# optional prompt");
    expect(text).toContain("# optional expression");
    const callerPatches = cordisPatches(initial);
    expect(cordisPatches(text)).toEqual([
      ...callerPatches,
      { insert: [canonicalEntry()] },
    ]);
    expect(await uninstall()).toBe("removed");
    expect(cordisPatches(await read())).toEqual(callerPatches);
    expect(await readBackup()).toBe(initial);
  });

  it("repairs a wrong package while preserving its configured environment", async () => {
    const { writeRows, read, setup } = await harnessClient();
    const entry = canonicalEntry();
    const config = {
      ...entry.config,
      env: { GHIDRA_INSTALL_DIR: "/caller/nondefault/ghidra" },
    };
    await writeRows([
      { insert: [{ ...entry, name: "not-the-harness-client", config }] },
    ]);
    expect(await setup()).toBe("configured");
    expect(parseYaml(await read())).toEqual([
      { insert: [{ ...entry, config }] },
    ]);
  });
});

const staleRegistrationYaml = (extraFields = "") => `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
${extraFields}`;

describe("DeepSeek Harness caller-selected platform", () => {
  it.each([
    ["win32", { GHIDRA_INSTALL_DIR: "/new", CALLER: "keep" }],
    [
      "linux",
      {
        ghidra_install_dir: "/old",
        CALLER: "keep",
        GHIDRA_INSTALL_DIR: "/new",
      },
    ],
  ] as const)(
    "writes environment names with %s identity",
    async (platform, env) => {
      const { client, write, read } = await harnessClient();
      await write(
        staleRegistrationYaml(`        env:
          ghidra_install_dir: /old
          CALLER: keep
`),
      );
      expect(
        (
          await configureClientConfiguration(
            client,
            { GHIDRA_INSTALL_DIR: "/new" },
            command,
            undefined,
            platform,
          )
        ).status,
      ).toBe("configured");
      const patches = parseYaml(await read()) as {
        insert: { config?: { env?: Record<string, string> } }[];
      }[];
      const written = patches[0]?.insert[0]?.config?.env ?? {};
      expect(Object.entries(written)).toEqual(Object.entries(env));
    },
  );
});

describe("DeepSeek Harness registration identity", () => {
  it("reports the command from the last applicable direct patch", async () => {
    const { write, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    const initial = stringifyYaml([{ insert: [entry] }]);
    await write(initial);
    expect(await status()).toMatchObject({ state: "aligned", command });

    const redirect = {
      ...entry.config,
      command: "redirected-launcher",
      args: ["mcp"],
    };
    await write(initial + stringifyYaml([{ id: entry.id, config: redirect }]));
    expect(await status()).toMatchObject({
      state: "stale",
      command: ["redirected-launcher", "mcp"],
    });
    expect(await setup()).toBe("configured");
    expect(parseYaml(await read())).toEqual([{ insert: [entry] }]);
  });

  it("reports a foreign server name as stale on an otherwise aligned row", async () => {
    const { writeRows, status } = await harnessClient();
    const entry = canonicalEntry();
    await writeRows([{ insert: [entry] }]);
    expect(await status()).toMatchObject({ state: "aligned", command });

    entry.config.serverName = "other";
    await writeRows([{ insert: [entry] }]);
    expect(await status()).toMatchObject({ state: "stale", command });
  });

  it("creates the patch list for an absent file and empties it on uninstall", async () => {
    const { read, setup, uninstall } = await harnessClient();
    expect(await setup()).toBe("configured");
    const created = parseYaml(await read()) as unknown[];
    expect(created).toEqual([
      {
        insert: [
          {
            id: "rea-mcp",
            name: "@deepseek-ai/dsh-mcp-client",
            config: {
              serverName: "rea",
              transport: "stdio",
              command: command[0],
              args: command.slice(1),
              toolCallTimeoutMs: 450_000,
            },
          },
        ],
      },
    ]);
    expect(await uninstall()).toBe("removed");
    expect(await read()).toBe("[]\n");
  });
});

describe("DeepSeek Harness repair boundaries", () => {
  it("keeps group-targeted ownership for uninstall while setup rejects unknown activity", async () => {
    const { home, client, write, read, readBackup, inspect, setup, status } =
      await harnessClient();
    const initial = stringifyYaml([
      {
        id: "tools",
        insert: [
          canonicalEntry(),
          { id: "foreign-peer", name: "caller-plugin", config: { keep: true } },
        ],
      },
    ]);
    await write(initial);
    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("targets a group"),
    });
    expect(await setup()).toBe("failed");
    expect(await status()).toMatchObject({
      state: "stale",
      command: [...command],
    });
    expect(await read()).toBe(initial);
    const host = systemUninstallHost(home);
    expect(await host.inspectClient(client)).toBeUndefined();
    expect((await host.removeClient(client)).status).toBe("removed");
    expect(parseYaml(await read())).toEqual([
      {
        id: "tools",
        insert: [
          { id: "foreign-peer", name: "caller-plugin", config: { keep: true } },
        ],
      },
    ]);
    expect(await readBackup()).toBe(initial);
  });

  it("blocks malformed literal patches but still uninstalls a known owned sibling", async () => {
    const { home, client, write, read, inspect, setup } = await harnessClient();
    const initial = stringifyYaml([
      { insert: [canonicalEntry()] },
      "foreign-invalid-row",
    ]);
    await write(initial);

    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("Malformed Cordis patches"),
    });
    expect(await setup()).toBe("failed");
    expect(await read()).toBe(initial);

    const host = systemUninstallHost(home);
    expect(await host.inspectClient(client)).toBeUndefined();
    expect((await host.removeClient(client)).status).toBe("removed");
    expect(parseYaml(await read())).toEqual(["foreign-invalid-row"]);
  });

  it.each(["{ id: rea-mcp }", "7", "false", "''", "[null]"])(
    "blocks a non-list literal insert value %s before setup edits the file",
    async (insert) => {
      const { write, read, inspect, setup } = await harnessClient();
      const initial = `- insert: ${insert}\n`;
      await write(initial);

      expect(await inspect()).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining("Malformed Cordis patches"),
      });
      expect(await setup()).toBe("failed");
      expect(await read()).toBe(initial);
    },
  );

  it.each(["null", "caller-value", "[caller-value]"])(
    "refuses to edit REA config %s but removes the owned row",
    async (config) => {
      const {
        write,
        read,
        inspect,
        setup,
        uninstall,
        readBackup,
        expectNoBackup,
      } = await harnessClient();
      const initial = `# caller patch
- insert:
    - id: other
      name: caller-plugin
    - id: rea-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config: ${config}
`;
      await write(initial);
      expect(await inspect()).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining("config: Use a literal mapping"),
      });
      expect(await setup()).toBe("failed");
      expect(await read()).toBe(initial);
      await expectNoBackup();
      expect(await uninstall()).toBe("removed");
      expect(await read()).toContain("# caller patch");
      expect(parseYaml(await read())).toEqual([
        { insert: [{ id: "other", name: "caller-plugin" }] },
      ]);
      expect(await readBackup()).toBe(initial);
    },
  );

  it("refuses a multi-document patch without losing caller content", async () => {
    const { write, read, setup, uninstall, expectNoBackup } =
      await harnessClient();
    const initial = `${staleRegistrationYaml()}---
# preserve the second document and its comment
- insert:
    - id: caller
      name: caller-plugin
`;
    await write(initial);
    expect(await setup()).toBe("failed");
    expect(await uninstall()).toBe("failed");
    expect(await read()).toBe(initial);
    await expectNoBackup();
  });

  it("keeps Harness's null insert no-op editable", async () => {
    const { write, setup } = await harnessClient();
    await write("- insert: null\n");

    expect(await setup()).toBe("configured");
  });
});

it("recognizes REA inside nested Cordis groups and removes only its row", async () => {
  const { home, client, write, read, readBackup, inspect, setup, status } =
    await harnessClient();
  const entry = canonicalEntry();
  const callerPeer = { id: "caller-peer", name: "caller-plugin" };
  const opaque = {
    id: "caller-config",
    name: "caller-plugin",
    group: false,
    config: [entry],
  };
  const group = {
    id: "tools",
    name: "@deepseek-ai/cordis-plugin-group",
    group: true,
    config: [
      {
        id: "local",
        name: "@deepseek-ai/cordis-plugin-group",
        group: true,
        config: [entry, callerPeer, opaque],
      },
    ],
  };
  const initial = stringifyYaml([{ insert: [group] }]).replace(
    /^(\s*)- id: caller-peer$/m,
    "$1# keep group sibling\n$1- id: caller-peer",
  );
  await write(initial);

  expect(await inspect()).toMatchObject({
    status: "invalid",
    remediation: expect.stringContaining("group"),
  });
  expect(await status()).toMatchObject({
    state: "invalid",
    remediation: expect.stringContaining("group"),
  });
  expect(await setup()).toBe("failed");
  expect(await read()).toBe(initial);

  const host = systemUninstallHost(home);
  expect(await host.inspectClient(client)).toBeUndefined();
  expect((await host.removeClient(client)).status).toBe("removed");
  const text = await read();
  expect(parseYaml(text)).toEqual([
    {
      insert: [
        {
          ...group,
          config: [{ ...group.config[0], config: [callerPeer, opaque] }],
        },
      ],
    },
  ]);
  expect(text).toContain("# keep group sibling");
  expect((await host.removeClient(client)).status).toBe("skipped");
  expect(await read()).toBe(text);
  expect(await readBackup()).toBe(initial);
});

it("preserves alias-site comments when removing a nested DSH row", async () => {
  const { home, client, write, read, readBackup } = await harnessClient();
  const initial = `- insert:
    - id: holder
      name: caller-plugin
      config:
        group: &group
          id: tools
          name: "@deepseek-ai/cordis-plugin-group"
          group: true
          config: &rows
            - id: rea-mcp
              name: "@deepseek-ai/dsh-mcp-client"
            - id: caller-peer
              name: caller-plugin
    # caller group placement
    - *group # caller group explanation
    - id: second-tools
      name: "@deepseek-ai/cordis-plugin-group"
      group: true
      config: *rows # caller config explanation
`;
  await write(initial);
  const host = systemUninstallHost(home);
  expect((await host.removeClient(client)).status).toBe("removed");
  const text = await read();
  for (const comment of [
    "# caller group placement",
    "# caller group explanation",
    "# caller config explanation",
  ])
    expect(text).toContain(comment);
  const rows = loadedInserts(text);
  const expectedPeer = { id: "caller-peer", name: "caller-plugin" };
  expect(rows.find(({ id }) => id === "holder")?.config).toMatchObject({
    group: {
      config: [expect.objectContaining({ id: "rea-mcp" }), expectedPeer],
    },
  });
  for (const id of ["tools", "second-tools"])
    expect(rows.find((row) => row.id === id)?.config).toEqual([expectedPeer]);
  expect(await readBackup()).toBe(initial);
});

describe("DeepSeek Harness expression-backed structure", () => {
  it.each([
    [`- !!js process.env.DSH_PATCH\n`, "invalid"],
    [`- insert: !!js process.env.DSH_ROWS\n`, "invalid"],
    [`- insert: [!!js process.env.DSH_ROW]\n`, "invalid"],
    [
      `- insert:
  - id: dynamic-group
    name: "@deepseek-ai/cordis-plugin-group"
    group: true
    config: !!js callerGroupConfig
` + stringifyYaml([{ insert: [canonicalEntry()] }]),
      "stale",
    ],
    [
      `- insert:
  - id: caller-group
    name: "@deepseek-ai/cordis-plugin-group"
    group: !!js callerGroupEnabled
    config:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
`,
      "invalid",
    ],
  ] as const)(
    "retains dynamic insertion structure without appending or removing rows: %s",
    async (initial, state) => {
      const {
        home,
        client,
        write,
        read,
        expectNoBackup,
        inspect,
        setup,
        status,
      } = await harnessClient();
      await write(initial);
      expect(await setup()).toBe("failed");
      expect(await status()).toMatchObject({ state });
      expect(await inspect()).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining("unknown structure"),
      });
      expect(await read()).toBe(initial);
      const host = systemUninstallHost(home);
      expect((await host.removeClient(client)).status).toBe("retained");
      expect(await read()).toBe(initial);
      await expectNoBackup();
    },
  );
});

describe("DeepSeek Harness registration state", () => {
  it("diagnoses a disabled entry as stale and re-enables it on repair", async () => {
    const { writeRows, read, setup, status } = await harnessClient();
    await writeRows([{ insert: [{ ...canonicalEntry(), disabled: true }] }]);
    expect(await status()).toMatchObject({ state: "stale", command });

    expect(await setup()).toBe("configured");
    const patches = parseYaml(await read()) as {
      insert: { disabled?: unknown }[];
    }[];
    expect(patches[0]?.insert[0]?.disabled).toBeUndefined();
    expect(await setup()).toBe("unchanged");
  });

  it("inserts an otherwise matching direct-only registration", async () => {
    const { writeRows, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    await writeRows([entry]);
    expect(await status()).toMatchObject({ state: "missing" });
    expect(await setup()).toBe("configured");
    expect(parseYaml(await read())).toEqual([{ insert: [entry] }]);
  });

  it("keeps caller-owned config fields across a refresh", async () => {
    const { write, read, setup } = await harnessClient();
    const withCwd = (text: string): string =>
      text.replace("args: [mcp]", "args: [mcp]\n        cwd: /custom/workdir");
    await write(withCwd(staleRegistrationYaml()));

    expect(await setup()).toBe("configured");
    const patches = parseYaml(await read()) as {
      insert: { config: { cwd?: unknown; command?: unknown } }[];
    }[];
    expect(patches[0]?.insert[0]?.config.cwd).toBe("/custom/workdir");
    expect(patches[0]?.insert[0]?.config.command).toBe(command[0]);

    expect(await setup()).toBe("unchanged");
  });
});

describe("DeepSeek Harness tool call timeout", () => {
  it("derives a deadline beyond Node's timer ceiling for an overridden provider startup", async () => {
    const { read, setup } = await harnessClient();
    expect(
      await setup({
        REA_ANALYSIS_PROVIDER: "ida",
        REA_GHIDRA_STARTUP_TIMEOUT_MS: "2147483647",
      }),
    ).toBe("configured");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(2_147_603_647);
  });

  it("preserves a caller-selected positive timeout through a refresh", async () => {
    const { writeRows, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    await writeRows([
      {
        insert: [
          {
            ...entry,
            config: { ...entry.config, toolCallTimeoutMs: 900_000 },
          },
        ],
      },
    ]);
    expect(await setup()).toBe("unchanged");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(900_000);
    expect(await status()).toMatchObject({ state: "aligned" });
  });

  it("raises a configured timeout shorter than REA's recommendation", async () => {
    const { writeRows, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    await writeRows([
      {
        insert: [
          {
            ...entry,
            config: { ...entry.config, toolCallTimeoutMs: 300_000 },
          },
        ],
      },
    ]);
    expect(await status()).toMatchObject({
      state: "stale",
      advisory:
        "The configured toolCallTimeoutMs (300000 ms) is shorter than the 450000 ms REA recommends: its known provider allowance (330000 ms) plus 120000 ms of operation headroom. Setup writes toolCallTimeoutMs = 450000; it never lowers a longer value.",
    });
    expect(await setup()).toBe("configured");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(450_000);
    expect(await status()).toMatchObject({ state: "aligned" });
  });
});

describe("DeepSeek Harness tool call timeout repair", () => {
  it("repairs a registration without a tool timeout", async () => {
    const { write, read, setup, status } = await harnessClient();
    await write(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: ${command[0]}
        args: [${command.slice(1).join(", ")}]
`,
    );
    expect(await status()).toMatchObject({ state: "stale" });
    expect(await setup()).toBe("configured");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(450_000);
    expect(await status()).toMatchObject({ state: "aligned" });
    expect(await setup()).toBe("unchanged");
  });

  it("repairs a malformed literal timeout with the recommended deadline", async () => {
    const { writeRows, read, setup } = await harnessClient();
    const entry = canonicalEntry();
    await writeRows([
      {
        insert: [
          {
            ...entry,
            config: { ...entry.config, toolCallTimeoutMs: '"450000"' },
          },
        ],
      },
    ]);
    expect(await setup()).toBe("configured");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(450_000);
  });

  it("preserves an expression-backed timeout and reports its value unknown", async () => {
    const { write, read, setup, status } = await harnessClient();
    const document = parseDocument(
      stringifyYaml([{ insert: [canonicalEntry()] }]),
    );
    const expression = document.createNode("process.env.REA_TOOL_TIMEOUT");
    expression.tag = "tag:yaml.org,2002:js";
    expression.comment = " caller timeout";
    document.setIn([0, "insert", 0, "config", "toolCallTimeoutMs"], expression);
    const original = document.toString();
    await write(original);

    expect(await setup()).toBe("unchanged");
    expect(await read()).toBe(original);
    expect(await status()).toMatchObject({
      state: "aligned",
      advisory: expect.stringContaining("effective timeout is unknown"),
    });

    expect(await setup({ REA_ANALYSIS_PROVIDER: "ghidra" })).toBe("configured");
    const refreshed = await read();
    expect(
      cordisPatches(refreshed)[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toEqual({ __jsExpr: "process.env.REA_TOOL_TIMEOUT" });
    expect(refreshed).toContain("# caller timeout");
    expect(cordisPatches(refreshed)[0]?.insert?.[0]?.config?.env).toMatchObject(
      { REA_ANALYSIS_PROVIDER: "ghidra" },
    );
  });
});

describe("DeepSeek Harness canonical row repair", () => {
  it("normalizes two individually aligned insertions", async () => {
    const { write, writeRows, read, setup, status } = await harnessClient();
    const row = { insert: [canonicalEntry()] };
    await writeRows([row]);
    expect(await status()).toMatchObject({ state: "aligned", command });

    await write(stringifyYaml([row, row], { aliasDuplicateObjects: false }));
    expect(await status()).toMatchObject({ state: "stale", command });
    expect(await setup()).toBe("configured");
    expect(parseYaml(await read())).toEqual([row]);
    expect(await setup()).toBe("unchanged");
    expect(await status()).toMatchObject({ state: "aligned", command });
  });

  it("keeps Cordis expression tags on caller-owned config fields", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      staleRegistrationYaml(`        cwd: !!js process.cwd() # caller launch directory
`),
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.cwd()");
    expect(text).toContain("# caller launch directory");
    expect(text).not.toContain("stale-launcher");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert: { config: { cwd?: unknown; command?: unknown } }[];
    }[];
    expect(patches[0]?.insert[0]?.config.command).toBe(command[0]);
    expect(patches[0]?.insert[0]?.config.cwd).toBe("process.cwd()");

    expect(await setup()).toBe("unchanged");
    expect(await read()).toContain("!!js process.cwd()");
  });

  it("keeps a Cordis tag from the direct patch that owns the effective config", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: first-launcher
        args: [mcp]
- id: rea-mcp
  config:
    serverName: rea
    transport: stdio
    command: stale-launcher
    args: [mcp]
    cwd: !!js process.cwd()
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.cwd()");
    expect(text).not.toContain("stale-launcher");
    expect(text).not.toContain("first-launcher");
    expect(text).not.toMatch(/^- id: rea-mcp$/mu);
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert?: { config?: { cwd?: unknown } }[];
    }[];
    expect(patches).toHaveLength(1);
    expect(patches[0]?.insert?.[0]?.config?.cwd).toBe("process.cwd()");
  });
});

describe("DeepSeek Harness document edges", () => {
  it("keeps Cordis tags on environment values that were not overridden", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      staleRegistrationYaml(`        env:
          OTHER: !!js process.env.OTHER
          TOKEN: !!js process.env.TOKEN # caller token
`),
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.TOKEN");
    expect(text).toContain("# caller token");
    expect(text).toContain("!!js process.env.OTHER");
    expect(text).not.toContain("stale-launcher");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert: { config: { env?: Record<string, string>; command?: string } }[];
    }[];
    expect(patches[0]?.insert[0]?.config.command).toBe(command[0]);
    expect(patches[0]?.insert[0]?.config.env).toEqual({
      OTHER: "process.env.OTHER",
      TOKEN: "process.env.TOKEN",
    });

    expect(await setup()).toBe("unchanged");
    expect(await read()).toContain("!!js process.env.TOKEN");
  });

  it("replaces only the environment entry a caller overrode", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      staleRegistrationYaml(`        env:
          OTHER: !!js process.env.OTHER
          TOKEN: !!js process.env.TOKEN
`),
    );

    expect(await setup({ TOKEN: "literal-override" })).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.OTHER");
    expect(text).not.toContain("!!js process.env.TOKEN");
    expect(text).toContain("literal-override");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert: { config: { env?: Record<string, string> } }[];
    }[];
    expect(patches[0]?.insert[0]?.config.env).toEqual({
      OTHER: "process.env.OTHER",
      TOKEN: "literal-override",
    });
  });

  it("appends a registration to a comment-only patch file", async () => {
    const { write, read, setup, uninstall, status } = await harnessClient();
    const notes = "# harness notes\n# keep me\n";
    await write(notes);

    expect(await status()).toMatchObject({ state: "missing" });
    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("# harness notes");
    expect(text).toContain("# keep me");
    expect(text).toContain("id: rea-mcp");
    expect(text).not.toMatch(/^null$/mu);

    expect(await setup()).toBe("unchanged");
    expect(await uninstall()).toBe("removed");
    const removed = await read();
    expect(removed).toContain("# harness notes");
    expect(removed).toContain("# keep me");
    expect(removed).not.toContain("rea-mcp");
    expect(removed).not.toMatch(/^null$/mu);
  });
});

describe("DeepSeek Harness entry ownership", () => {
  it("removes a stale launcher and a direct-only row by entry id", async () => {
    const { write, read, uninstall } = await harnessClient();
    await write(
      `- insert:
    - id: other-tool
      name: other
      config:
        command: keep-me
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
`,
    );

    expect(await uninstall()).toBe("removed");
    const removed = await read();
    expect(removed).toContain("other-tool");
    expect(removed).not.toContain("rea-mcp");
    expect(removed).not.toContain("stale-launcher");

    await write(
      `- id: other-tool
  config:
    command: keep-me
- id: rea-mcp
  name: "@deepseek-ai/dsh-mcp-client"
  config: {}
`,
    );
    expect(await uninstall()).toBe("removed");
    const direct = await read();
    expect(direct).toContain("other-tool");
    expect(direct).not.toContain("rea-mcp");
  });

  it("treats an expression disabled state as stale and clears it", async () => {
    const { write, read, setup, status } = await harnessClient();
    await write(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      disabled: !!js process.env.DISABLE_REA === "1"
      config:
        serverName: rea
        transport: stdio
        command: ${command[0]}
        args: [${command.slice(1).join(", ")}]
`,
    );

    expect(await status()).toMatchObject({ state: "stale" });
    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).not.toContain("DISABLE_REA");
    expect(text).not.toContain("disabled:");
    expect(await setup()).toBe("unchanged");
    expect(await status()).toMatchObject({ state: "aligned" });
  });

  it("keeps a Cordis expression on a known environment setting", async () => {
    const { write, read, setup, status } = await harnessClient();
    await write(
      staleRegistrationYaml(`        env:
          GHIDRA_INSTALL_DIR: !!js process.env.GHIDRA_INSTALL_DIR
`),
    );

    expect(await status()).toMatchObject({ state: "stale" });
    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.GHIDRA_INSTALL_DIR");
    expect(text).not.toContain("stale-launcher");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert: { config: { env?: Record<string, string> } }[];
    }[];
    expect(patches[0]?.insert[0]?.config.env).toEqual({
      GHIDRA_INSTALL_DIR: "process.env.GHIDRA_INSTALL_DIR",
    });
    expect(await setup()).toBe("unchanged");
    expect(await read()).toContain("!!js process.env.GHIDRA_INSTALL_DIR");
  });
});

describe("DeepSeek Harness budget resolver expressions", () => {
  const budgetResolver = (budgetMs: number) =>
    Object.assign(async () => ok(budgetMs), {
      budgetSettings: () => new Set(["REA_IDA_MCP_CONFIG"]),
    });

  it("keeps an environment expression while a budget resolver is supplied", async () => {
    const { home, client, write, read } = await harnessClient();
    await write(
      staleRegistrationYaml(`        env:
          GHIDRA_INSTALL_DIR: !!js process.env.GHIDRA_INSTALL_DIR
`),
    );
    const resolver = budgetResolver(45_000);
    expect(
      await readClientRegistrationStatuses(home, undefined, {
        platform: process.platform,
        environment: {},
        resolveProviderRequestBudget: resolver,
      }),
    ).toMatchObject([
      expect.objectContaining({ client: "dsh", state: "stale" }),
    ]);
    expect(
      (await configureClientConfiguration(client, {}, command, resolver))
        .status,
    ).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.GHIDRA_INSTALL_DIR");
    expect(text).not.toContain("stale-launcher");
  });

  it("derives the declared provider request budget into the written timeout", async () => {
    const { home, client, write, read } = await harnessClient();
    await write(staleRegistrationYaml());
    const resolver = budgetResolver(900_000);
    expect(
      (await configureClientConfiguration(client, {}, command, resolver))
        .status,
    ).toBe("configured");
    expect(
      cordisPatches(await read())[0]?.insert?.[0]?.config?.toolCallTimeoutMs,
    ).toBe(1_020_000);
    expect(
      await readClientRegistrationStatuses(home, undefined, {
        platform: process.platform,
        environment: {},
        resolveProviderRequestBudget: resolver,
      }),
    ).toMatchObject([
      expect.objectContaining({ client: "dsh", state: "aligned" }),
    ]);
  });

  it("fails closed when a budget-read setting stays an expression", async () => {
    const { client, write, read } = await harnessClient();
    const initial = staleRegistrationYaml(`        env:
          REA_IDA_MCP_CONFIG: !!js process.env.REA_IDA_MCP_CONFIG
`);
    await write(initial);
    const resolver = budgetResolver(900_000);
    expect(
      (await configureClientConfiguration(client, {}, command, resolver))
        .status,
    ).toBe("failed");
    expect(await read()).toBe(initial);
  });
});

describe("DeepSeek Harness alias collapse", () => {
  it("collapses an aliased insertion and keeps an unrelated alias", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- &other
  insert:
    - id: other-tool
      name: other
      config:
        command: keep-me
- *other
- &row
  insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
- *row
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("*other");
    expect(text).not.toContain("*row");
    expect(text).not.toContain("stale-launcher");
    const patches = parseYaml(text) as { insert?: { id?: string }[] }[];
    const reaRows = patches.flatMap(({ insert }) =>
      (insert ?? []).filter((entry) => entry.id === "rea-mcp"),
    );
    expect(reaRows).toHaveLength(1);
    expect(await setup()).toBe("unchanged");
  });

  it("collapses an aliased entry inside one insertion", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- insert:
    - &entry
      id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
    - *entry
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).not.toContain("*entry");
    const patches = parseYaml(text) as { insert?: { id?: string }[] }[];
    expect(
      patches.flatMap(({ insert }) =>
        (insert ?? []).filter((entry) => entry.id === "rea-mcp"),
      ),
    ).toHaveLength(1);
    expect(await setup()).toBe("unchanged");
  });
});

describe("DeepSeek Harness alias targets", () => {
  it("keeps a Cordis tag when the config map is an alias", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- &cfg
  cwd: !!js process.cwd() # caller launch directory
  serverName: rea
  transport: stdio
  command: stale-launcher
  args: [mcp]
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config: *cfg
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.cwd()");
    expect(text).toContain("# caller launch directory");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert?: { config?: { cwd?: unknown; command?: unknown } }[];
    }[];
    const row = patches.find((patch) => patch.insert !== undefined);
    expect(row?.insert?.[0]?.config?.cwd).toBe("process.cwd()");
    expect(row?.insert?.[0]?.config?.command).toBe(command[0]);
    expect(await setup()).toBe("unchanged");
  });
});

describe("DeepSeek Harness alias identity", () => {
  it("keeps unrelated rows when a valid insertion list is aliased", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- holder: &rows
  - id: other-tool
    name: other
    config:
      command: keep-me
  - id: rea-mcp
    name: "@deepseek-ai/dsh-mcp-client"
    config:
      serverName: rea
      transport: stdio
      command: stale-launcher
      args: [mcp]
- insert: *rows
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).not.toContain("*rows");
    expect(text).toContain("stale-launcher");
    const patches = parseYaml(text) as {
      insert?: { id?: string; config?: { command?: string } }[];
    }[];
    const inserted = patches.flatMap((patch) => patch.insert ?? []);
    expect(inserted.filter((entry) => entry.id === "other-tool")).toHaveLength(
      1,
    );
    expect(inserted.filter((entry) => entry.id === "rea-mcp")).toEqual([
      expect.objectContaining({
        config: expect.objectContaining({ command: command[0] }),
      }),
    ]);
    expect(await setup()).toBe("unchanged");
  });

  it("keeps an aliased Cordis tag on an environment value", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- insert: []
  callerExpression: &expr !!js process.env.TOKEN
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
        env:
          TOKEN: *expr
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.TOKEN");
    expect(text).toContain("*expr");
    expect(text).not.toContain("stale-launcher");
    expect(await setup()).toBe("unchanged");
  });

  it("recognizes an aliased entry id", async () => {
    const { write, read, setup, uninstall } = await harnessClient();
    await write(
      `- insert: []
  holder: &entryId rea-mcp
- insert:
    - id: *entryId
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
`,
    );

    expect(await setup()).toBe("configured");
    const patches = parseYaml(await read()) as {
      insert?: { id?: string }[];
    }[];
    expect(
      patches.flatMap((patch) =>
        (patch.insert ?? []).filter((entry) => entry.id === "rea-mcp"),
      ),
    ).toHaveLength(1);
    expect(await uninstall()).toBe("removed");
    expect(await read()).not.toContain("*entryId");
  });
});

describe("DeepSeek Harness alias cleanup", () => {
  it("keeps tags when the environment map is an alias", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- &reaEnv
  TOKEN: !!js process.env.TOKEN
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
        env: *reaEnv
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.env.TOKEN");
    expect(text).not.toContain("stale-launcher");
    expect(await setup()).toBe("unchanged");
  });

  it("does not validate an aliased Cordis path expression as a literal", async () => {
    const { write, read, setup, status } = await harnessClient();
    await write(
      `- insert: []
  callerExpression: &expr !!js process.env.GHIDRA_INSTALL_DIR
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
        env:
          GHIDRA_INSTALL_DIR: *expr
`,
    );

    expect(await status()).toMatchObject({ state: "stale" });
    expect(await setup()).toBe("configured");
    expect(await read()).toContain("!!js process.env.GHIDRA_INSTALL_DIR");
  });

  it("removes an aliased insert list on uninstall", async () => {
    const { write, read, uninstall } = await harnessClient();
    await write(
      `- insert: &rows
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: ${command[0]}
        args: [${command.slice(1).join(", ")}]
- insert: *rows
`,
    );

    expect(await uninstall()).toBe("removed");
    const text = await read();
    expect(text).not.toContain("rea-mcp");
    expect(text).not.toContain("*rows");
  });
});

describe("DeepSeek Harness root aliases", () => {
  it("uses a direct patch replayed by a root alias as the winning config", async () => {
    const { write, read, setup, status } = await harnessClient();
    await write(
      `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: first-launcher
        args: [mcp]
        env:
          GHIDRA_INSTALL_DIR: /absolute/ghidra
- &patch
  id: rea-mcp
  config:
    serverName: rea
    transport: stdio
    command: aliased-launcher
    args: [mcp]
    env:
      GHIDRA_INSTALL_DIR: !!js process.env.GHIDRA_INSTALL_DIR
- id: rea-mcp
  config:
    serverName: rea
    transport: stdio
    command: intervening-launcher
    args: [mcp]
    env:
      GHIDRA_INSTALL_DIR: /absolute/other-ghidra
- *patch
`,
    );

    expect(await status()).toMatchObject({
      state: "stale",
      command: ["aliased-launcher", "mcp"],
    });
    expect(await setup()).toBe("configured");
    const entry = canonicalEntry();
    expect(cordisPatches(await read())).toEqual([
      {
        insert: [
          {
            ...entry,
            config: {
              ...entry.config,
              env: {
                GHIDRA_INSTALL_DIR: {
                  __jsExpr: "process.env.GHIDRA_INSTALL_DIR",
                },
              },
            },
          },
        ],
      },
    ]);
  });

  it("removes a root alias of the owned insertion on uninstall", async () => {
    const { write, read, uninstall } = await harnessClient();
    await write(
      `- &row
  insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: ${command[0]}
        args: [${command.slice(1).join(", ")}]
- *row
`,
    );

    expect(await uninstall()).toBe("removed");
    const text = await read();
    expect(text).not.toContain("rea-mcp");
    expect(text).not.toContain("*row");
  });

  it("keeps a Cordis tag when the only owned row is an alias", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- &entry
  id: rea-mcp
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: rea
    transport: stdio
    command: stale-launcher
    args: [mcp]
    cwd: !!js process.cwd()
- insert:
    - *entry
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("!!js process.cwd()");
    expect(text).not.toContain("stale-launcher");
    const patches = parseYaml(text, { logLevel: "error" }) as {
      insert?: { config?: { cwd?: unknown; command?: unknown } }[];
    }[];
    const row = patches.find((patch) => patch.insert !== undefined);
    expect(row?.insert?.[0]?.config?.cwd).toBe("process.cwd()");
    expect(row?.insert?.[0]?.config?.command).toBe(command[0]);
  });
});

const loadedInserts = (
  text: string,
): { id?: string; config?: { command?: string } }[] => {
  const patches = parseYaml(text) as {
    insert?: { id?: string; config?: { command?: string } }[];
  }[];
  return patches.flatMap((patch) => patch.insert ?? []);
};

describe("DeepSeek Harness inert anchors", () => {
  it("keeps unrelated rows when the only active insertion is a root alias", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- holder: &op
    insert:
      - id: other-tool
        name: other
        config:
          command: keep-me
      - id: rea-mcp
        name: "@deepseek-ai/dsh-mcp-client"
        config:
          serverName: rea
          transport: stdio
          command: stale-launcher
          args: [mcp]
- *op
`,
    );

    expect(await setup()).toBe("configured");
    const inserted = loadedInserts(await read());
    expect(inserted.filter((entry) => entry.id === "other-tool")).toHaveLength(
      1,
    );
    expect(inserted.filter((entry) => entry.id === "rea-mcp")).toEqual([
      expect.objectContaining({
        config: expect.objectContaining({ command: command[0] }),
      }),
    ]);
    expect(await setup()).toBe("unchanged");
  });

  it("keeps unrelated rows when uninstall removes that root alias", async () => {
    const { write, read, uninstall } = await harnessClient();
    await write(
      `- holder: &op
    insert:
      - id: other-tool
        name: other
        config:
          command: keep-me
      - id: rea-mcp
        name: "@deepseek-ai/dsh-mcp-client"
        config:
          serverName: rea
          transport: stdio
          command: ${command[0]}
          args: [${command.slice(1).join(", ")}]
- *op
`,
    );

    expect(await uninstall()).toBe("removed");
    const text = await read();
    expect(parseYaml(text)).toBeTruthy();
    const inserted = loadedInserts(text);
    expect(inserted.filter((entry) => entry.id === "other-tool")).toHaveLength(
      1,
    );
    expect(inserted.filter((entry) => entry.id === "rea-mcp")).toHaveLength(0);
  });
});

describe("DeepSeek Harness alias anchors", () => {
  it.each(["setup", "uninstall"] as const)(
    "retains caller alias annotations when %s removes their anchor",
    async (operation) => {
      const { write, read, readBackup, setup, uninstall } =
        await harnessClient();
      const initial = `- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        command: &oldLauncher stale-launcher
- insert:
    - id: caller
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        command:
          # caller command explanation
          *oldLauncher # caller inline comment
        transport: &callerTransport stdio
        env:
          CALLER_TRANSPORT: *callerTransport # unrelated alias
`;
      await write(initial);
      expect(operation === "setup" ? await setup() : await uninstall()).toBe(
        operation === "setup" ? "configured" : "removed",
      );
      const text = await read();
      expect(loadedInserts(text).find(({ id }) => id === "caller")).toEqual({
        id: "caller",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          command: "stale-launcher",
          transport: "stdio",
          env: { CALLER_TRANSPORT: "stdio" },
        },
      });
      expect(text).toContain("# caller command explanation");
      expect(text).toContain("# caller inline comment");
      expect(text).toContain("*callerTransport # unrelated alias");
      expect(text).not.toContain("*oldLauncher");
      expect(await readBackup()).toBe(initial);
    },
  );

  it("rewrites an entry id alias before removing its anchor", async () => {
    const { write, read, setup } = await harnessClient();
    await write(
      `- id: &entryId rea-mcp
  config:
    serverName: rea
    transport: stdio
    command: stale-launcher
    args: [mcp]
- insert:
    - id: *entryId
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: stale-launcher
        args: [mcp]
`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).not.toContain("*entryId");
    expect(
      loadedInserts(text).filter((entry) => entry.id === "rea-mcp"),
    ).toHaveLength(1);
    expect(await setup()).toBe("unchanged");
  });

  it("drops a replayed root alias after its insert alias is emptied", async () => {
    const { write, read, readBackup, uninstall } = await harnessClient();
    const initial = `- holder: &rows
  - id: rea-mcp
    name: "@deepseek-ai/dsh-mcp-client"
    config:
      serverName: rea
      transport: stdio
      command: ${command[0]}
      args: [${command.slice(1).join(", ")}]
- &op
  insert: *rows
- *op
`;
    await write(initial);

    expect(await uninstall()).toBe("removed");
    const text = await read();
    expect(text).not.toContain("*op");
    expect(parseYaml(text)).toEqual([parseYaml(initial)[0]]);
    expect(await readBackup()).toBe(initial);
  });
});

const cordisPatches = (text: string) =>
  parseYaml(text, {
    customTags: [
      {
        tag: "tag:yaml.org,2002:js",
        resolve: (source: string) => ({ __jsExpr: source }),
      },
    ],
  }) as { insert?: { id?: string; config?: Record<string, unknown> }[] }[];

const canonicalEntry = () => ({
  id: "rea-mcp",
  name: "@deepseek-ai/dsh-mcp-client",
  config: {
    serverName: "rea",
    transport: "stdio",
    command: command[0],
    args: command.slice(1),
    toolCallTimeoutMs: 450_000,
  },
});

describe("DeepSeek Harness runtime environment validation", () => {
  it.each([
    ["HOPPER_LOADER_ARGS_JSON", "{"],
    ["REA_REFERENCE_SECRET_PATTERNS_JSON", '[""]'],
    ["REA_GHIDRA_COMPILER_SPEC_ID", "borlandcpp"],
  ])("refuses invalid literal %s before writing", async (setting, value) => {
    const { write, read, expectNoBackup, inspect, setup, status } =
      await harnessClient();
    const entry = canonicalEntry();
    const original = stringifyYaml([
      {
        insert: [
          { ...entry, config: { ...entry.config, env: { [setting]: value } } },
        ],
      },
    ]);
    await write(original);
    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining(setting),
    });
    expect(await status()).toMatchObject({
      state: "invalid",
      remediation: expect.stringContaining(setting),
    });
    expect(await setup()).toBe("failed");
    expect(await read()).toBe(original);
    await expectNoBackup();
  });

  it("keeps an expression-backed companion unknown until a literal override replaces it", async () => {
    const { client, write, read, readBackup, inspect, setup, status } =
      await harnessClient();
    const entry = canonicalEntry();
    const document = parseDocument(
      stringifyYaml([
        {
          insert: [
            {
              ...entry,
              config: {
                ...entry.config,
                command: "stale",
                env: {
                  REA_GHIDRA_COMPILER_SPEC_ID: "borlandcpp",
                  CALLER_SETTING: "keep",
                },
              },
            },
          ],
        },
      ]),
    );
    for (const setting of [
      "REA_GHIDRA_LANGUAGE_ID",
      "HOPPER_LOADER_ARGS_JSON",
    ]) {
      const expression = document.createNode(`process.env.${setting}`);
      expression.tag = "tag:yaml.org,2002:js";
      document.setIn([0, "insert", 0, "config", "env", setting], expression);
    }
    const original = document.toString();
    await write(original);
    expect(await inspect()).toMatchObject({ status: "update" });
    expect(await setup()).toBe("configured");
    const configured = await read();
    expect(configured).toContain("!!js process.env.REA_GHIDRA_LANGUAGE_ID");
    expect(configured).toContain("!!js process.env.HOPPER_LOADER_ARGS_JSON");
    expect(configured).toContain("CALLER_SETTING: keep");
    expect(await status()).toMatchObject({ state: "aligned" });
    expect(await setup()).toBe("unchanged");
    await expect(
      inspectClientConfiguration(
        client,
        { HOPPER_LOADER_ARGS_JSON: "{" },
        command,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("HOPPER_LOADER_ARGS_JSON"),
    });
    await expect(
      inspectClientConfiguration(
        client,
        { REA_GHIDRA_LANGUAGE_ID: "" },
        command,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("REA_GHIDRA_LANGUAGE_ID"),
    });
    expect(await read()).toBe(configured);
    const overrides = {
      REA_GHIDRA_LANGUAGE_ID: "x86:LE:32:default",
      HOPPER_LOADER_ARGS_JSON: '[""]',
    };
    expect(
      await configureClientConfiguration(client, overrides, command),
    ).toMatchObject({ status: "configured" });
    expect(cordisPatches(await read())[0]?.insert?.[0]?.config?.env).toEqual({
      REA_GHIDRA_COMPILER_SPEC_ID: "borlandcpp",
      CALLER_SETTING: "keep",
      ...overrides,
    });
    expect(await readBackup()).toBe(original);
  });
});

describe("DeepSeek Harness source ownership", () => {
  it.each(["setup", "uninstall"])(
    "preserves unrelated rows in a later externally anchored operation during %s",
    async (operation) => {
      const { write, read, readBackup, setup, uninstall } =
        await harnessClient();
      const initial = `${stringifyYaml([{ insert: [canonicalEntry()] }])}- holder: &op
    insert:
      - id: other-tool
        name: other
        config: {command: keep-me}
      - id: rea-mcp
        name: '@deepseek-ai/dsh-mcp-client'
        config: {serverName: rea, transport: stdio, command: stale, args: [mcp]}
- *op
`;
      await write(initial);
      expect(operation === "setup" ? await setup() : await uninstall()).toBe(
        operation === "setup" ? "configured" : "removed",
      );
      const entries = loadedInserts(await read());
      expect(entries.filter(({ id }) => id === "other-tool")).toEqual([
        { id: "other-tool", name: "other", config: { command: "keep-me" } },
      ]);
      expect(entries.filter(({ id }) => id === "rea-mcp")).toHaveLength(
        operation === "setup" ? 1 : 0,
      );
      expect(await readBackup()).toBe(initial);
    },
  );

  it.each(["inline", "aliased config"])(
    "snapshots environment aliases before replacing their anchor in %s",
    async (shape) => {
      const { write, read, setup } = await harnessClient();
      const config = `serverName: rea
      transport: stdio
      command: stale-launcher
      args: [mcp]
      env:
        A: &expr !!js process.env.TOKEN # caller expression
        B: *expr
`;
      const initial =
        shape === "inline"
          ? `- insert:\n    - id: rea-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        ${config.replaceAll("\n", "\n  ").trimEnd()}\n`
          : `- holder: &cfg\n      ${config}- insert:\n    - id: rea-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: *cfg\n`;
      await write(initial);
      expect(await setup({ A: "literal-override" })).toBe("configured");
      const text = await read();
      const row = cordisPatches(text)
        .flatMap((op) => op.insert ?? [])
        .find(({ id }) => id === "rea-mcp");
      expect(row?.config?.env).toEqual({
        A: "literal-override",
        B: { __jsExpr: "process.env.TOKEN" },
      });
      expect(text).toContain("# caller expression");
      expect(await setup({ A: "literal-override" })).toBe("unchanged");
    },
  );

  it("keeps expression aliases used by unrelated rows when removing their source entry", async () => {
    const { write, read, uninstall } = await harnessClient();
    const initial = `- insert:
    - id: rea-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        command: stale
        cwd: &cwd !!js process.cwd()
    - id: other-tool
      name: other
      config:
        cwd: *cwd
`;
    await write(initial);
    expect(await uninstall()).toBe("removed");
    expect(cordisPatches(await read())).toEqual([
      {
        insert: [
          {
            id: "other-tool",
            name: "other",
            config: { cwd: { __jsExpr: "process.cwd()" } },
          },
        ],
      },
    ]);
  });
});

describe("DeepSeek Harness registration applicability", () => {
  it("preserves literal scalar keys in unrelated and caller-owned config", async () => {
    const { write, read, setup } = await harnessClient();
    const initial = `- insert:
    - id: other
      name: caller-plugin
      config: {1: one, true: yes}
    - id: rea-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config: {command: stale, extra: {2: two}}
`;
    await write(initial);
    expect(await setup()).toBe("configured");
    const rows = cordisPatches(await read())[0]?.insert;
    expect(rows?.[0]?.config).toEqual({ "1": "one", true: "yes" });
    expect(rows?.[1]?.config?.extra).toEqual({ "2": "two" });
    expect(await setup()).toBe("unchanged");
  });

  it("uses direct-patch names as selectors and preserves the actual effective config", async () => {
    const { write, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    const initial = stringifyYaml([
      {
        insert: [
          {
            ...entry,
            name: "other-package",
            config: { ...entry.config, env: { FROM_INSERT: "keep-me" } },
          },
        ],
      },
      {
        id: "rea-mcp",
        name: entry.name,
        config: { ...entry.config, env: { FROM_SKIPPED_PATCH: "discard-me" } },
      },
    ]);
    await write(initial);
    expect(await status()).toMatchObject({ state: "stale" });
    expect(await setup()).toBe("configured");
    expect(cordisPatches(await read())[0]?.insert?.[0]?.config?.env).toEqual({
      FROM_INSERT: "keep-me",
    });
    expect(await status()).toMatchObject({ state: "aligned" });
  });

  it.each(["serverName", "transport", "command", "args"] as const)(
    "distinguishes expression-backed %s from literal launcher values",
    async (key) => {
      const { write, read, setup, status } = await harnessClient();
      const entry = canonicalEntry();
      const doc = stringifyYaml([{ insert: [entry] }]);
      const { parseDocument } = await import("yaml");
      const yaml = parseDocument(doc);
      const expression = yaml.createNode(
        key === "args" ? "[]" : String(entry.config[key]),
      );
      expression.tag = "tag:yaml.org,2002:js";
      yaml.setIn([0, "insert", 0, "config", key], expression);
      await write(yaml.toString());
      expect((await status())?.state).not.toBe("aligned");
      expect(await setup()).toBe("configured");
      expect(cordisPatches(await read())).toEqual([{ insert: [entry] }]);
      expect(await status()).toMatchObject({ state: "aligned" });
    },
  );

  it("keeps caller config separate from package, duplicate and activation diagnostics", async () => {
    const { write, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    const initial = stringifyYaml([
      {
        insert: [
          {
            ...entry,
            config: {
              ...entry.config,
              package: "caller-package",
              duplicate: "caller-state",
              disabled: "caller-value",
              enabled: false,
            },
          },
        ],
      },
    ]);
    await write(initial);
    expect(await setup()).toBe("unchanged");
    expect(await status()).toMatchObject({ state: "aligned" });
    expect(await read()).toBe(initial);
  });

  it.each([
    "- &cycle {holder: *cycle}\n",
    "- insert: [\n",
    "- insert: *missing\n",
    [
      "- holder: &a [value, value]",
      "- holder: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
      "- holder: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
      "- insert: [{id: rea-mcp, config: {extra: *c}}]",
    ].join("\n"),
    "- insert: [{id: rea-mcp, name: '@deepseek-ai/dsh-mcp-client', config: !!js process.env.CONFIG}]\n",
  ])("refuses unsafe YAML without mutation: %s", async (initial) => {
    const { write, read, expectNoBackup, setup } = await harnessClient();
    await write(initial);
    expect(await setup()).toBe("failed");
    expect(await read()).toBe(initial);
    await expectNoBackup();
  });
});

describe("DeepSeek Harness ownership and editability", () => {
  it.each([
    `- insert: [{id: !!js '"rea-mcp"', name: caller-plugin}]\n`,
    `- id: !!js '"rea-mcp"'\n  config: {command: caller-launcher}\n`,
    `- holder: &id !!js '"rea-mcp"'\n- insert: [{id: *id}]\n`,
  ])("retains registrations with unknown ID ownership: %s", async (initial) => {
    const { home, client, write, read, expectNoBackup, setup, status } =
      await harnessClient();
    await write(initial);
    expect(await status()).toMatchObject({ state: "invalid" });
    expect(await setup()).toBe("failed");
    const host = systemUninstallHost(home);
    expect(await host.inspectClient(client)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining(
        "Expression-backed Cordis IDs have unknown ownership; use literal IDs",
      ),
    });
    expect(await host.removeClient(client)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining(
        "Expression-backed Cordis IDs have unknown ownership; use literal IDs",
      ),
    });
    expect(await read()).toBe(initial);
    await expectNoBackup();
  });

  it.each(["selector", "insertion"] as const)(
    "preserves unknown %s name applicability while allowing owned removal",
    async (expressionPosition) => {
      const { home, client, write, read, readBackup, setup, status } =
        await harnessClient();
      const { parseDocument } = await import("yaml");
      const yaml = parseDocument(
        stringifyYaml([
          { insert: [canonicalEntry()] },
          {
            id: "rea-mcp",
            name: "@deepseek-ai/dsh-mcp-client",
            config: { command: "patched-launcher" },
          },
        ]),
      );
      const expression = yaml.createNode('"@deepseek-ai/dsh-mcp-client"');
      expression.tag = "tag:yaml.org,2002:js";
      yaml.setIn(
        expressionPosition === "selector"
          ? [1, "name"]
          : [0, "insert", 0, "name"],
        expression,
      );
      const initial = yaml.toString();
      await write(initial);
      expect(await status()).toMatchObject({ state: "stale" });
      expect(await setup()).toBe("failed");
      expect(await read()).toBe(initial);
      const host = systemUninstallHost(home);
      expect(await host.inspectClient(client)).toBeUndefined();
      expect((await host.removeClient(client)).status).toBe("removed");
      expect(parseYaml(await read())).toEqual([]);
      expect(await readBackup()).toBe(initial);
    },
  );
});

describe("DeepSeek Harness aliased mapping keys", () => {
  it.each(["setup", "uninstall"])(
    "resolves owned fields and preserves caller config during %s",
    async (operation) => {
      const { write, read, readBackup, setup, uninstall, status } =
        await harnessClient();
      const initial = `- holder: &insertKey insert
- holder: &idKey id
- holder: &configKey config
- holder: &envKey env
- ? *insertKey
  : - ? *idKey
      : rea-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      ? *configKey
      : command: stale
        ? *envKey
        : TOKEN: keep-me
    - id: other
      name: caller-plugin
`;
      await write(initial);
      expect(operation === "setup" ? await setup() : await uninstall()).toBe(
        operation === "setup" ? "configured" : "removed",
      );
      const entries = loadedInserts(await read());
      expect(entries.filter(({ id }) => id === "other")).toEqual([
        { id: "other", name: "caller-plugin" },
      ]);
      const owned = entries.filter(({ id }) => id === "rea-mcp");
      expect(owned).toHaveLength(operation === "setup" ? 1 : 0);
      if (operation === "setup") {
        expect(owned[0]?.config).toMatchObject({ env: { TOKEN: "keep-me" } });
        expect(await status()).toMatchObject({ state: "aligned" });
        expect(await setup()).toBe("unchanged");
      }
      expect(await readBackup()).toBe(initial);
    },
  );
});

describe("DeepSeek Harness ordered selector applicability", () => {
  it.each(["before insertion", "before replacement"])(
    "discards selector uncertainty %s",
    async (position) => {
      const { write, read, setup, uninstall, status } = await harnessClient();
      const selector = `- id: rea-mcp
  name: !!js '"@deepseek-ai/dsh-mcp-client"'
  config: {command: ignored-launcher, env: {IGNORED: discarded}}
`;
      const insertion = stringifyYaml([{ insert: [canonicalEntry()] }]);
      const initial =
        position === "before insertion"
          ? selector + insertion
          : insertion + selector + insertion;
      await write(initial);
      expect((await status())?.state).toBe(
        position === "before insertion" ? "aligned" : "stale",
      );
      expect(await setup()).toBe(
        position === "before insertion" ? "unchanged" : "configured",
      );
      expect(await status()).toMatchObject({ state: "aligned" });
      const text = await read();
      expect(
        cordisPatches(text)
          .flatMap((patch) => patch.insert ?? [])
          .filter(({ id }) => id === "rea-mcp"),
      ).toEqual([canonicalEntry()]);
      if (position === "before insertion") expect(text).toBe(initial);
      expect(await uninstall()).toBe("removed");
      expect(loadedInserts(await read())).toEqual([]);
    },
  );
});

describe("DeepSeek Harness caller node metadata", () => {
  it.each(["environment", "launcher", "arguments"])(
    "preserves scalar and argument comments during %s repairs",
    async (repair) => {
      const { write, read, readBackup, setup, status } = await harnessClient();
      const entry = canonicalEntry();
      const yaml = parseDocument(
        stringifyYaml([
          {
            insert: [
              {
                ...entry,
                config: {
                  ...entry.config,
                  ...(repair === "launcher" ? { command: "stale" } : {}),
                  ...(repair === "arguments"
                    ? { command: "stale", args: ["mcp", "--legacy"] }
                    : {}),
                  env: { TOKEN: "original" },
                },
              },
            ],
          },
        ]),
      );
      for (const path of [
        [0, "insert", 0, "id"],
        [0, "insert", 0, "name"],
        ...["serverName", "transport", "command", "args"].map((key) => [
          0,
          "insert",
          0,
          "config",
          key,
        ]),
        [0, "insert", 0, "config", "env", "TOKEN"],
      ]) {
        const node = yaml.getIn(path, true);
        if (!isNode(node)) throw new Error("missing caller node");
        node.comment = ` caller ${path.at(-1)}`;
        node.commentBefore = ` before ${path.at(-1)}`;
      }
      const args = yaml.getIn([0, "insert", 0, "config", "args"], true);
      if (!isSeq(args) || !isNode(args.items[0]))
        throw new Error("missing launcher arguments");
      args.items[0].comment = " caller argument";
      if (repair === "arguments") {
        if (!isNode(args.items[1])) throw new Error("missing old argument");
        args.items[1].comment = " removed argument explanation";
      }
      const initial = yaml.toString();
      await write(initial);
      expect(await setup({ TOKEN: "updated" })).toBe("configured");
      const text = await read();
      for (const key of [
        "id",
        "name",
        "serverName",
        "transport",
        "command",
        "args",
        "TOKEN",
      ]) {
        expect(text).toContain(`# caller ${key}`);
        expect(text).toContain(`# before ${key}`);
      }
      expect(text).toContain("# caller argument");
      if (repair === "arguments") {
        expect(text).toContain("# removed argument explanation");
        const updatedArgs = parseDocument(text).getIn(
          [0, "insert", 0, "config", "args"],
          true,
        );
        if (!isSeq(updatedArgs)) throw new Error("missing updated arguments");
        expect(updatedArgs.commentBefore).toContain(
          "removed argument explanation",
        );
        const mcp = updatedArgs.items.find(
          (item) => isNode(item) && "value" in item && item.value === "mcp",
        );
        expect(isNode(mcp) ? mcp.comment : undefined).toContain(
          "caller argument",
        );
      }
      expect(loadedInserts(text)).toEqual([
        {
          ...entry,
          config: { ...entry.config, env: { TOKEN: "updated" } },
        },
      ]);
      expect(await status()).toMatchObject({ state: "aligned" });
      expect(await setup({ TOKEN: "updated" })).toBe("unchanged");
      expect(await read()).toBe(text);
      expect(await readBackup()).toBe(initial);
    },
  );
});

describe("DeepSeek Harness uninstall of a shared operation", () => {
  it("keeps a group insert from activating its ignored overrides on uninstall", async () => {
    const { home, client, write, read, readBackup } = await harnessClient();
    const entry = canonicalEntry();
    const initial = `- insert:
    - id: tools
      name: "@deepseek-ai/cordis-plugin-group"
      group: true
      config:
        - id: user-a
          name: plugin-a
- id: user-a
  config:
    sandbox: permissive
# caller group patch
- id: tools
  config:
    sandbox: strict
  insert:
    - id: rea-mcp
      name: "${entry.name}"
      config:
        serverName: rea
        transport: stdio
        command: ${entry.config.command}
        args: ${JSON.stringify(entry.config.args)}
`;
    await write(initial);

    const host = systemUninstallHost(home);
    expect((await host.removeClient(client)).status).toBe("removed");
    const text = await read();
    expect(parseYaml(text)).toEqual([
      {
        insert: [
          {
            id: "tools",
            name: "@deepseek-ai/cordis-plugin-group",
            group: true,
            config: [{ id: "user-a", name: "plugin-a" }],
          },
        ],
      },
      { id: "user-a", config: { sandbox: "permissive" } },
      { id: "tools", config: { sandbox: "strict" }, insert: [] },
    ]);
    expect(text).toContain("# caller group patch");
    expect((await host.removeClient(client)).status).toBe("skipped");
    expect(await read()).toBe(text);
    expect(await readBackup()).toBe(initial);
  });

  it("keeps an operation's own fields when setup removes a second REA row from it", async () => {
    const { write, read, setup, status } = await harnessClient();
    const entry = canonicalEntry();
    const row = (launcher: string) => `    - id: rea-mcp
      name: "${entry.name}"
      config:
        serverName: rea
        transport: stdio
        command: ${launcher}
        args: [mcp]
`;
    await write(
      `- insert:
${row("first-launcher")}# caller operation
- disabled: false
  insert:
${row("second-launcher")}`,
    );

    expect(await setup()).toBe("configured");
    const text = await read();
    expect(text).toContain("# caller operation");
    expect(loadedInserts(text)).toHaveLength(1);
    expect((parseYaml(text) as unknown[]).at(-1)).toEqual({
      disabled: false,
      insert: [],
    });
    expect(await status()).toMatchObject({ state: "aligned" });
  });

  it("drops an emptied operation that targets REA's own row", async () => {
    const { home, client, writeRows, read } = await harnessClient();
    await writeRows([
      { insert: [{ id: "user-a", name: "plugin-a" }] },
      {
        id: "rea-mcp",
        config: { serverName: "rea" },
        insert: [canonicalEntry()],
      },
    ]);

    const host = systemUninstallHost(home);
    expect((await host.removeClient(client)).status).toBe("removed");
    expect(parseYaml(await read())).toEqual([
      { insert: [{ id: "user-a", name: "plugin-a" }] },
    ]);
  });

  it.each([
    { selector: { id: "tools" } },
    { selector: { name: "tools" } },
    { selector: { id: "tools", name: "tools" } },
  ])(
    "drops an emptied operation left with only its target selector $selector",
    async ({ selector }) => {
      const { writeRows, read, uninstall } = await harnessClient();
      await writeRows([
        { insert: [{ id: "user-a", name: "plugin-a" }] },
        { ...selector, insert: [canonicalEntry()] },
      ]);

      expect(await uninstall()).toBe("removed");
      expect(parseYaml(await read())).toEqual([
        { insert: [{ id: "user-a", name: "plugin-a" }] },
      ]);
    },
  );

  it("still drops an insert-only operation that REA's row emptied", async () => {
    const { writeRows, read, uninstall } = await harnessClient();
    await writeRows([
      { insert: [{ id: "user-a", name: "plugin-a" }] },
      { insert: [canonicalEntry()] },
    ]);

    expect(await uninstall()).toBe("removed");
    expect(parseYaml(await read())).toEqual([
      { insert: [{ id: "user-a", name: "plugin-a" }] },
    ]);
  });
});

it.each([{ CALLER: "callerValue\0value" }, { "CALLER\0NAME": "callerValue" }])(
  "refuses a NUL environment entry without repeating its value: %j",
  async (env) => {
    const { writeRows, read, inspect, setup, expectNoBackup } =
      await harnessClient();
    const entry = canonicalEntry();
    await writeRows([
      { insert: [{ ...entry, config: { ...entry.config, env } }] },
    ]);
    const original = await read();
    const inspected = await inspect();
    expect(inspected).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("NUL"),
    });
    expect(JSON.stringify(inspected)).not.toContain("callerValue");
    expect(await setup()).toBe("failed");
    expect(await read()).toBe(original);
    await expectNoBackup();
  },
);

it("keeps Cordis YAML syntax failures distinct from unresolved ID ownership", async () => {
  const { home, client, write, read, expectNoBackup } = await harnessClient();
  const initial = "- insert: [{id: [unterminated\n";
  await write(initial);
  const host = systemUninstallHost(home);
  try {
    const inspected = await host.inspectClient(client);
    expect(inspected).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("Invalid or unsupported Cordis YAML"),
    });
    expect(inspected?.detail).not.toContain("unknown ownership");
    expect(await read()).toBe(initial);
    await expectNoBackup();
  } finally {
    await host.close?.();
  }
});

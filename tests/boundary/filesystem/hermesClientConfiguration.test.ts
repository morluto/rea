import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMap, parse as parseYaml, parseDocument } from "yaml";

import { resolveHermesClientHome } from "../../../src/application/HermesClientHome.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import {
  clientSkillDirectories,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

const command = currentClientRegistrationCommand({
  platform: process.platform,
});

const ownedYamlInline = `{command: ${JSON.stringify(command[0])}, args: ${JSON.stringify(command.slice(1))}}`;
const ownedYamlBlock = `command: ${JSON.stringify(command[0])}\n    args: ${JSON.stringify(command.slice(1))}`;

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const requiredHermesClient = (
  home: string,
  environment: Parameters<typeof supportedClients>[2],
) => {
  const client = supportedClients(home, process.platform, environment).find(
    ({ name }) => name === "hermes",
  );
  if (client === undefined) throw new Error("missing Hermes client");
  return client;
};

const writeHermesConfiguration = async (scenario: string, original: string) => {
  const home = await createTestTempDirectory(`rea-hermes-${scenario}-`);
  const directory = join(home, ".hermes");
  await mkdir(directory);
  const path = join(directory, "config.yaml");
  await writeFile(path, original);
  const client = requiredHermesClient(home, { HERMES_HOME: directory });
  return clientConfigurationFile(home, client, command);
};

const hermesPath = (
  env: Parameters<typeof supportedClients>[2],
  platform: NodeJS.Platform = "linux",
) =>
  supportedClients(join("/home/a"), platform, env).find(
    ({ name }) => name === "hermes",
  );

describe("Hermes registration source retention", () => {
  it("round-trips setup and removal while other servers remain inherited", async () => {
    const original =
      "shared: &shared\n  mcp_servers:\n    other: {command: other-server}\n<<: *shared\n";
    const { read, setup, uninstall } = await writeHermesConfiguration(
      "inherited-lifecycle",
      original,
    );
    expect(await setup()).toMatchObject({
      status: "configured",
    });
    expect(await setup()).toMatchObject({
      status: "unchanged",
    });
    expect(await uninstall()).toMatchObject({
      status: "removed",
    });
    const written = await read();
    const document = parseYaml(written, { version: "1.1" }) as {
      mcp_servers: Record<string, unknown>;
    };
    expect(document.mcp_servers).toEqual({
      other: { command: "other-server" },
    });
    expect(
      parseYaml(written.replace("other-server", "new-server"), {
        version: "1.1",
      }),
    ).toMatchObject({
      mcp_servers: { other: { command: "new-server" } },
    });
  });

  it("keeps other servers inherited when setup updates REA", async () => {
    const original = `shared: &shared\n  mcp_servers:\n    rea: ${ownedYamlInline}\n    other: {command: other-server}\n<<: *shared\n`;
    const { read, readBackup, setup } = await writeHermesConfiguration(
      "inherited-setup",
      original,
    );
    expect(await setup({ CUSTOM: "value" })).toMatchObject({
      status: "configured",
    });
    const written = await read();
    expect(parseYaml(written, { version: "1.1" })).toMatchObject({
      mcp_servers: {
        rea: { env: { CUSTOM: "value" } },
        other: { command: "other-server" },
      },
    });
    expect(
      parseYaml(written.replace("other-server", "new-server"), {
        version: "1.1",
      }),
    ).toMatchObject({ mcp_servers: { other: { command: "new-server" } } });
    expect(await readBackup()).toBe(original);
  });
});

describe("Hermes inherited registration removal", () => {
  it("does not remove an override if that would reactivate an inherited registration", async () => {
    const original = `shared: &shared\n  mcp_servers:\n    rea: ${ownedYamlInline}\n    other: {command: other-server}\n<<: *shared\n`;
    const { read, setup, uninstall } = await writeHermesConfiguration(
      "inherited-override",
      original,
    );
    expect(await setup({ CUSTOM: "value" })).toMatchObject({
      status: "configured",
    });
    const configured = await read();
    expect(await uninstall()).toMatchObject({
      status: "failed",
      detail: expect.stringContaining(
        "Remove it at the shared source before rerunning uninstall",
      ),
    });
    expect(await read()).toBe(configured);
  });

  it.each([
    `shared: &shared\n  rea: ${ownedYamlInline}\nmcp_servers:\n  <<: *shared\n`,
    `shared: &shared\n  mcp_servers:\n    rea: ${ownedYamlInline}\n<<: *shared\n`,
  ])(
    "reports an inherited registration without writing its shared source",
    async (original) => {
      const { read, expectNoBackup, uninstall } =
        await writeHermesConfiguration("inherited-server", original);
      expect(await uninstall()).toMatchObject({
        status: "failed",
        detail: expect.stringContaining("inherited from a YAML merge"),
      });
      expect(await read()).toBe(original);
      await expectNoBackup();
    },
  );

  it("updates a registration selected through an aliased YAML key", async () => {
    const original = `server_name: &server_name rea\nmcp_servers:\n  ? *server_name\n  :\n    ${ownedYamlBlock}\n    marker: retained\n`;
    const { read, setup } = await writeHermesConfiguration(
      "key-alias",
      original,
    );
    expect(await setup({ CUSTOM: "value" })).toMatchObject({
      status: "configured",
    });
    const written = await read();
    expect(written).toContain("*server_name");
    const servers = parseDocument(written, { version: "1.1" }).get(
      "mcp_servers",
      true,
    );
    expect(isMap(servers) && servers.items).toHaveLength(1);
    expect(parseYaml(written, { version: "1.1" })).toMatchObject({
      mcp_servers: { rea: { marker: "retained", env: { CUSTOM: "value" } } },
    });
  });

  it("retains inherited registration settings through setup", async () => {
    const original = `defaults: &defaults\n  metadata: {marker: old}\nmcp_servers:\n  rea:\n    <<: *defaults\n    ${ownedYamlBlock}\n`;
    const { read, readBackup, setup } = await writeHermesConfiguration(
      "merged-fields",
      original,
    );
    expect(await setup({ CUSTOM: "value" })).toMatchObject({
      status: "configured",
    });
    const written = await read();
    expect(written).toContain("<<: *defaults");
    const changed = written.replace("marker: old", "marker: new");
    expect(parseYaml(changed, { version: "1.1" })).toMatchObject({
      mcp_servers: { rea: { metadata: { marker: "new" } } },
    });
    expect(await readBackup()).toBe(original);
  });

  it("preserves distinct keys beside a changed launcher field", async () => {
    const original = `mcp_servers:\n  rea:\n    ${ownedYamlBlock}\n    1: numeric\n    "1": string\n`;
    const { read, setup } = await writeHermesConfiguration(
      "mixed-fields",
      original,
    );
    expect(await setup({ CUSTOM: "value" })).toMatchObject({
      status: "configured",
    });
    const written = await read();
    expect(written).toContain('    1: numeric\n    "1": string');
  });

  it.each([
    '      1: numeric\n      "1": string',
    "      2026-10-14T00:00:00.123456Z: first\n      2026-10-14T00:00:00.123457Z: second",
  ])(
    "retains distinct YAML keys in an existing registration: %s",
    async (keys) => {
      const original = `mcp_servers:\n  rea:\n    ${ownedYamlBlock}\n    metadata:\n${keys}\n`;
      const { read, readBackup, setup } = await writeHermesConfiguration(
        "mixed-keys",
        original,
      );
      const result = await setup({ CUSTOM: "value" });
      expect(result.status, JSON.stringify(result)).toBe("configured");
      const written = await read();
      expect(written).toContain(keys);
      expect(await readBackup()).toBe(original);
    },
  );
});

describe("Hermes configuration paths", () => {
  it("preserves unrelated distinct timestamp keys during registration", async () => {
    const original =
      "history:\n  2026-10-14T00:00:00.123456Z: first\n  2026-10-14T00:00:00.123457Z: second\n";
    const { read, readBackup, setup } = await writeHermesConfiguration(
      "timestamp-keys",
      original,
    );
    expect(await setup()).toMatchObject({
      status: "configured",
    });
    const written = await read();
    expect(written).toContain(original.trimEnd());
    expect(await readBackup()).toBe(original);
  });

  it.skipIf(process.platform === "win32")(
    "configures the filesystem-selected Hermes home through symlink parent traversal",
    async () => {
      const home = await createTestTempDirectory("rea-hermes-path-selection-");
      await mkdir(join(home, "physical", "child"), { recursive: true });
      await symlink(join(home, "physical", "child"), join(home, "alias"));
      const selected = `${home}/alias/..`;
      const original = "model: selected-home\n";
      const decoy = "model: lexical-parent\n";
      await writeFile(join(home, "physical", "config.yaml"), original);
      await writeFile(join(home, "config.yaml"), decoy);
      const environment = { HERMES_HOME: selected };
      const client = requiredHermesClient(home, environment);
      expect(client.markerPath).toBe(selected);
      expect(client.configPath).toBe(`${selected}/config.yaml`);
      expect(
        clientSkillDirectories(
          home,
          ["hermes"],
          environment,
          HOST_PLATFORM.platform,
        ).directories,
      ).toEqual([{ client: "hermes", directory: `${selected}/skills` }]);
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "configured",
      });
      expect(
        await readFile(join(home, "physical", "config.yaml"), "utf8"),
      ).toContain("mcp_servers:");
      expect(
        await readFile(
          join(home, "physical", "config.yaml.rea.backup"),
          "utf8",
        ),
      ).toBe(original);
      expect(await readFile(join(home, "config.yaml"), "utf8")).toBe(decoy);
    },
  );

  it("resolves config.yaml under the platform Hermes home", () => {
    expect(hermesPath({})).toMatchObject({
      name: "hermes",
      displayName: "Hermes",
      configPath: join("/home/a", ".hermes", "config.yaml"),
      markerPath: join("/home/a", ".hermes"),
      format: "hermes",
    });
    expect(
      hermesPath({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32")
        ?.configPath,
    ).toBe(join("C:\\Users\\a\\AppData\\Local", "hermes", "config.yaml"));
  });

  it.each(["%UserProfile%", "$UserProfile", "${userprofile}"])(
    "expands Windows Hermes home references in both destinations: %s",
    async (reference) => {
      const home = await createTestTempDirectory("rea-hermes-variable-");
      const env = { USERPROFILE: home, HERMES_HOME: `${reference}/agent` };
      expect(hermesPath(env, "win32")?.configPath).toBe(
        join(home, "agent", "config.yaml"),
      );
      expect(
        clientSkillDirectories(home, ["hermes"], env, "win32").directories,
      ).toEqual([
        { client: "hermes", directory: join(home, "agent", "skills") },
      ]);
    },
  );

  it("keeps unresolved Hermes references and respects POSIX case", async () => {
    const home = await createTestTempDirectory("rea-hermes-case-");
    const env = { ProfileRoot: home, HERMES_HOME: `${home}/$profileroot` };
    expect(hermesPath(env, "linux")?.markerPath).toBe(
      join(home, "$profileroot"),
    );
    expect(
      hermesPath({ HERMES_HOME: `${home}/%Unknown%` }, "win32")?.markerPath,
    ).toBe(join(home, "%Unknown%"));
    expect(
      hermesPath({ ...env, HERMES_HOME: "%PROFILEROOT%/agent" }, "win32")
        ?.markerPath,
    ).toBe(join(home, "agent"));
  });

  it("expands and trims Hermes overrides without changing the suffix", () => {
    expect(hermesPath({ HERMES_HOME: "  ~/profile  " })?.markerPath).toBe(
      join("/home/a", "profile"),
    );
    expect(
      hermesPath({
        HERMES_HOME: "${PROFILE_ROOT}/agent",
        PROFILE_ROOT: "/custom",
      })?.markerPath,
    ).toBe(join("/custom", "agent"));
    expect(
      hermesPath({
        HERMES_HOME: "$PROFILE_ROOT/agent",
        PROFILE_ROOT: "/custom",
      })?.markerPath,
    ).toBe(join("/custom", "agent"));
    expect(hermesPath({ LOCALAPPDATA: "  " }, "win32")?.markerPath).toBe(
      join("/home/a", "AppData", "Local", "hermes"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "expands the named OS account independently of the selected home",
    () => {
      const account = userInfo();
      for (const suffix of ["", "/rea-owned-profile", "//rea-owned-profile"]) {
        expect(
          hermesPath({ HERMES_HOME: `~${account.username}${suffix}` })
            ?.markerPath,
        ).toBe(join(account.homedir, suffix));
      }
      expect(
        hermesPath({
          HERMES_HOME: "$PROFILE",
          PROFILE: `~${account.username}/rea-owned-profile`,
        })?.markerPath,
      ).toBe(join(account.homedir, "rea-owned-profile"));
    },
  );

  it.each(["linux", "win32"] as const)(
    "keeps an unresolved named home diagnostic without exposing a write destination on %s",
    (platform) => {
      const requested = `~${userInfo().username}-other/rea-profile`;
      expect(hermesPath({ HERMES_HOME: requested }, platform)).toMatchObject({
        configPath: requested,
        configPathError: expect.stringContaining("absolute HERMES_HOME"),
      });
      expect(
        hermesPath({ HERMES_HOME: requested }, platform),
      ).not.toHaveProperty("markerPath");
    },
  );

  it("honours HERMES_HOME and Hermes's data-directory suffix", () => {
    expect(
      hermesPath({ HERMES_HOME: join("/srv", "hermes") })?.configPath,
    ).toBe(join("/srv", "hermes", "config.yaml"));
    // A blank override falls through to the platform default.
    expect(hermesPath({ HERMES_HOME: "  " })?.configPath).toBe(
      join("/home/a", ".hermes", "config.yaml"),
    );
    expect(hermesPath({ HERMES_DATA_DIR_SUFFIX: "-dev" })?.configPath).toBe(
      join("/home/a", ".hermes-dev", "config.yaml"),
    );
    expect(
      hermesPath(
        {
          HERMES_DATA_DIR_SUFFIX: "-dev",
          LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local",
        },
        "win32",
      )?.configPath,
    ).toBe(join("C:\\Users\\a\\AppData\\Local", "hermes-dev", "config.yaml"));
  });
});

describe("Hermes sticky profile selection", () => {
  const nativeHome = (home: string, suffix = "") =>
    process.platform === "win32"
      ? join(home, "AppData", "Local", `hermes${suffix}`)
      : join(home, `.hermes${suffix}`);
  const environment = (home: string, root?: string, suffix = "") => ({
    LOCALAPPDATA: join(home, "AppData", "Local"),
    HERMES_DATA_DIR_SUFFIX: suffix,
    HERMES_HOME: root,
  });
  const writeProfile = async (root: string, name: string) => {
    const directory = join(root, "profiles", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "config.yaml"), `model: ${name}\n`);
    return directory;
  };
  const resolve = (home: string, root?: string, suffix?: string) =>
    resolveHermesClientHome(
      home,
      process.platform,
      environment(home, root, suffix),
    );

  it.each(["", "-dev"])(
    "follows the native selection with suffix %j and leaves an explicit profile alone",
    async (suffix) => {
      const home = await createTestTempDirectory("rea-hermes-sticky-");
      const native = nativeHome(home, suffix);
      const coder = await writeProfile(native, "coder");
      const other = await writeProfile(native, "other");
      await writeFile(join(native, "active_profile"), "\uFEFFCoDeR\r\n");
      expect(resolve(home, undefined, suffix)).toBe(coder);
      expect(resolve(home, other, suffix)).toBe(other);
    },
  );

  it.each([false, true])(
    "selects from the override root, not the native home (native linked: %s)",
    async (linked) => {
      const home = await createTestTempDirectory("rea-hermes-nested-");
      const native = nativeHome(home);
      await mkdir(join(native, ".."), { recursive: true });
      if (linked) {
        const physical = join(home, "hermes-data");
        await mkdir(physical);
        await symlink(
          physical,
          native,
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const root = join(native, "sub");
      const other = await writeProfile(root, "other");
      await writeProfile(root, "coder");
      expect(resolve(home, root)).toBe(root);
      await writeFile(join(native, "active_profile"), "coder");
      expect(() => resolve(home)).toThrow('Hermes profile "coder" is missing');
      expect(resolve(home, root)).toBe(root);
      await writeProfile(native, "coder");
      await writeFile(join(root, "active_profile"), "other");
      expect(resolve(home, root)).toBe(other);
      await writeFile(join(root, "active_profile"), "ghost");
      expect(() => resolve(home, root)).toThrow('Hermes profile "ghost"');
    },
  );

  it.each(["default", "DEFAULT", ""])(
    "keeps the root home for the saved name %j",
    async (name) => {
      const root = await createTestTempDirectory("rea-hermes-default-");
      await writeFile(join(root, "active_profile"), name);
      expect(resolve(root, root)).toBe(root);
    },
  );

  it.each([
    ["../escape", "Invalid saved"],
    ["root", "Invalid saved"],
    ["ghost", "no profile identity"],
  ])("refuses the unusable saved profile %s", async (name, message) => {
    const root = await createTestTempDirectory("rea-hermes-unusable-");
    await mkdir(join(root, "profiles", "ghost"), { recursive: true });
    await writeFile(join(root, "active_profile"), name);
    expect(() => resolve(root, root)).toThrow(message);
    expect((await readdir(root)).sort()).toEqual([
      "active_profile",
      "profiles",
    ]);
  });

  it("keeps an absent override below a linked directory of the native home", async () => {
    const home = await createTestTempDirectory("rea-hermes-ancestor-");
    const native = nativeHome(home);
    const physical = join(home, "hermes-data");
    await writeProfile(native, "coder");
    await writeFile(join(native, "active_profile"), "coder");
    await mkdir(physical);
    await symlink(
      physical,
      join(native, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const root of [join(native, "new"), join(native, "link", "new")]) {
      expect(resolve(home, root)).toBe(root);
      await mkdir(root);
      expect(resolve(home, root)).toBe(root);
    }
  });
});

describe("Hermes unresolved home identity", () => {
  it.skipIf(process.platform === "win32")(
    "keeps a new custom home reached through a native-home symlink outside native sticky selection",
    async () => {
      const home = await createTestTempDirectory("rea-hermes-new-alias-");
      const native = join(home, ".hermes");
      const profile = join(native, "profiles", "coder");
      const external = join(home, "external");
      await mkdir(profile, { recursive: true });
      await mkdir(external);
      await writeFile(join(profile, "config.yaml"), "model: native-profile\n");
      await writeFile(join(native, "active_profile"), "coder\n");
      await symlink(external, join(native, "alias"));
      const selected = join(native, "alias", "new-home");
      const environment = { HERMES_HOME: selected };
      const client = requiredHermesClient(home, environment);
      expect(client.markerPath).toBe(selected);
      expect(
        clientSkillDirectories(
          home,
          ["hermes"],
          environment,
          HOST_PLATFORM.platform,
        ).directories,
      ).toEqual([{ client: "hermes", directory: join(selected, "skills") }]);
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "configured",
      });
      expect(
        await readFile(join(external, "new-home", "config.yaml"), "utf8"),
      ).toContain("mcp_servers:");
      expect(await readFile(join(profile, "config.yaml"), "utf8")).toBe(
        "model: native-profile\n",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a dangling home alias unresolved instead of selecting a native profile",
    async () => {
      const home = await createTestTempDirectory("rea-hermes-dangling-home-");
      const native = join(home, ".hermes");
      const profile = join(native, "profiles", "coder");
      await mkdir(profile, { recursive: true });
      await writeFile(join(profile, "config.yaml"), "model: native-profile\n");
      await writeFile(join(native, "active_profile"), "coder\n");
      await symlink(join(home, "missing-external"), join(native, "alias"));
      const selected = join(native, "alias", "new-home");
      const environment = { HERMES_HOME: selected };
      const client = supportedClients(home, process.platform, environment).find(
        ({ name }) => name === "hermes",
      );
      expect(client).toMatchObject({
        configPath: selected,
        configPathError: expect.stringContaining("Cannot resolve"),
      });
      expect(client).not.toHaveProperty("markerPath");
      expect(
        clientSkillDirectories(
          home,
          ["hermes"],
          environment,
          HOST_PLATFORM.platform,
        ),
      ).toMatchObject({
        directories: [],
        unresolved: [{ client: "hermes", path: selected }],
      });
      expect(await readFile(join(profile, "config.yaml"), "utf8")).toBe(
        "model: native-profile\n",
      );
    },
  );
});

const hermesClient = async () => {
  const home = await createTestTempDirectory("rea-hermes-");
  const client = supportedClients(home, process.platform, {}).find(
    ({ name }) => name === "hermes",
  );
  if (client?.markerPath === undefined)
    throw new Error("missing Hermes client");
  await mkdir(client.markerPath, { recursive: true });
  return clientConfigurationFile(home, client, command);
};

describe("Hermes YAML shape diagnostics", () => {
  it.each(
    [
      "!!set {rea: null}",
      `!!omap [{rea: ${ownedYamlInline}}]`,
      "!!timestamp 2001-12-15",
      "!!binary cmVh",
    ]
      .flatMap((value) => [
        {
          original: `${value}\n`,
          problem: "The configuration root must be an object",
        },
        {
          original: `mcp_servers: ${value}\n`,
          problem: '"mcp_servers" must be an object',
        },
      ])
      .concat(
        [
          "null\n",
          "~\n",
          "# Hermes configuration\nnull\n",
          "--- ~\n",
          "--- !!null\n",
          '!!null ""\n',
          "--- &empty\n",
        ].map((original) => ({
          original,
          problem: "The configuration root must be an object",
        })),
      ),
  )(
    "blocks setup and uninstall before changes for tagged or null non-record YAML: $original",
    async ({ original, problem }) => {
      const { home, client, write, read, expectNoBackup, inspect, setup } =
        await hermesClient();
      const cursor = join(home, ".cursor", "mcp.json");
      const cursorOriginal =
        '{"mcpServers":{"rea":{"command":"rea","args":["mcp"]}}}';
      await mkdir(join(home, ".cursor"));
      await writeFile(cursor, cursorOriginal);
      await write(original);
      expect(await inspect()).toMatchObject({
        status: "invalid",
        remediation: `Configuration ${client.configPath} is malformed: ${problem}`,
      });
      expect(await setup()).toEqual({
        status: "failed",
        reason: "readback",
      });
      const result = await runUninstall(
        false,
        systemUninstallHost(home, undefined, {}),
      );
      expect(result.status).toBe("failed");
      expect(result.items).toContainEqual({
        name: "hermes",
        status: "failed",
        configuration_path: client.configPath,
        detail: `Configuration was not changed: ${problem}. Repair it, then rerun uninstall.`,
      });
      expect(await read()).toBe(original);
      expect(await readFile(cursor, "utf8")).toBe(cursorOriginal);
      await expectNoBackup();
      await expect(
        readFile(`${cursor}.rea.backup`, "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});

describe("Hermes YAML registration", () => {
  it("writes mcp_servers, preserves comments, reads back, and uninstalls", async () => {
    const { write, read, setup, uninstall, status } = await hermesClient();
    await write(
      `# Hermes configuration
display:
  language: en
mcp_servers:
  # An independently managed server.
  other:
    command: other-server
`,
    );

    expect((await setup()).status).toBe("configured");
    const text = await read();
    expect(text).toContain("# Hermes configuration");
    expect(text).toContain("# An independently managed server.");
    expect(parseYaml(text)).toEqual({
      display: { language: "en" },
      mcp_servers: {
        other: { command: "other-server" },
        rea: {
          command: command[0],
          args: command.slice(1),
          enabled: true,
          timeout: 450,
        },
      },
    });

    expect(await setup()).toEqual({
      status: "unchanged",
    });
    expect(await status()).toMatchObject({ state: "aligned", command });

    expect((await uninstall()).status).toBe("removed");
    expect(parseYaml(await read())).toEqual({
      display: { language: "en" },
      mcp_servers: { other: { command: "other-server" } },
    });
  });

  it("keeps unrelated long YAML scalars on their original lines", async () => {
    const { write, read, setup, uninstall } = await hermesClient();
    const prompt = "Keep this sentence on one line. ".repeat(8).trim();
    const original = `# Hermes configuration
model:
  personality: ${prompt}
mcp_servers:
  other:
    command: other-server
`;
    await write(original);
    expect((await setup()).status).toBe("configured");
    const text = await read();
    expect(text).toContain(`  personality: ${prompt}\n`);
    expect(parseYaml(text)).toMatchObject({ model: { personality: prompt } });
    expect((await uninstall()).status).toBe("removed");
    expect(await read()).toBe(original);
  });

  it("keeps unrelated numbers as written, including Discord IDs", async () => {
    const { write, read, setup, uninstall } = await hermesClient();
    const original = `discord:
  free_response_channels:
    - 1187654321098765432
  channel_prompts:
    1187654321098765433: Build questions.
    1187654321098765434: Release questions.
  mode: 0600
  min_score: 0.0000001
mcp_servers:
  other:
    command: other-server
`;
    await write(original);
    expect((await setup()).status).toBe("configured");
    const text = await read();
    expect(text.startsWith(original)).toBe(true);
    expect(parseYaml(text, { intAsBigInt: true })).toMatchObject({
      mcp_servers: {
        rea: { command: command[0], args: command.slice(1), enabled: true },
      },
    });
    expect((await uninstall()).status).toBe("removed");
    expect(await read()).toBe(original);
  });

  it("creates config.yaml when Hermes has no configuration yet", async () => {
    const { read, setup } = await hermesClient();
    const environment = { REA_MCP_OUTPUT_SCHEMA_PROFILE: "off" };
    expect((await setup(environment)).status).toBe("configured");
    expect(parseYaml(await read(), { version: "1.1" })).toEqual({
      mcp_servers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: environment,
          enabled: true,
          timeout: 450,
        },
      },
    });
  });

  it.each(["off", "2026-10-14", "12:34:56"])(
    "refuses an environment value %s that Hermes parses as a non-string",
    async (value) => {
      const { write, read, expectNoBackup, inspect, setup, status } =
        await hermesClient();
      const original = `mcp_servers:\n  rea:\n    ${ownedYamlBlock}\n    env:\n      CUSTOM_SETTING: ${value}\n`;
      await write(original);
      expect(await inspect()).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining("CUSTOM_SETTING"),
      });
      expect(await setup()).toMatchObject({ status: "failed" });
      expect(await status()).toMatchObject({ state: "invalid" });
      expect(await read()).toBe(original);
      await expectNoBackup();
    },
  );
});

describe("Hermes YAML empty configurations", () => {
  it("rejects multiple YAML documents before treating an empty first root as absent", async () => {
    const { write, read, expectNoBackup, inspect, setup } =
      await hermesClient();
    const original = `---\n---\nmcp_servers:\n  rea:\n    ${ownedYamlBlock}\n`;
    await write(original);
    expect(await inspect()).toMatchObject({ status: "invalid" });
    expect(await setup()).toEqual({
      status: "failed",
      reason: "readback",
    });
    expect(await read()).toBe(original);
    await expectNoBackup();
  });

  it.each([
    "",
    "\n",
    "# Hermes configuration\n",
    "---\n",
    "---\n# Hermes configuration\n",
  ])(
    "configures an empty config.yaml %j as a new document",
    async (original) => {
      const { write, read, setup, status } = await hermesClient();
      await write(original);
      expect((await setup()).status).toBe("configured");
      const text = await read();
      const kept = original.trimEnd();
      expect(text.slice(0, kept.length)).toBe(kept);
      expect(parseYaml(text)).toEqual({
        mcp_servers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            enabled: true,
            timeout: 450,
          },
        },
      });
      expect(await status()).toMatchObject({ state: "aligned", command });
    },
  );
});

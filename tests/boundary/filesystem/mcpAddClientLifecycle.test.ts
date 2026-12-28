import { expectResultValue } from "../../support/expectResultValue.js";
import { registerMcpClientsOnHost } from "../../fixtures/mcpRegistration.js";
import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseClientConfiguration } from "../../../src/application/ClientConfigurationDocument.js";
import { clientConfigurationRecordSchema } from "../../../src/application/ClientConfigurationValues.js";
import { parseGooseConfigurationYaml } from "../../../src/application/GooseConfigurationYaml.js";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import {
  readClientRegistrationInspections,
  readClientRegistrationStatuses,
} from "../../../src/application/ClientRegistrationStatus.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import {
  clientConfigurationAligned,
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { detectClients } from "../../fixtures/setupClientDetection.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import type { UninstallFileSystem } from "../../../src/application/UninstallShared.js";
import { existingMaintenanceScope } from "../../../src/application/UpdateMaintenance.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { uninstallFileSystem } from "../../support/uninstallFileSystem.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const platform = process.platform;
const command = currentClientRegistrationCommand({ platform });

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

it.each([
  { agent: "cline", client: "cline_vscode" },
  { agent: "kiro-cli", client: "kiro" },
  { agent: "mastracode", client: "mastracode" },
  { agent: "zed", client: "zed" },
  { agent: "amp", client: "amp" },
  { agent: "mcporter", client: "mcporter" },
  { agent: "fx", client: "fx" },
  { agent: "junie", client: "junie" },
  { agent: "goose", client: "goose" },
  { agent: "kilo", client: "kilo" },
])(
  "inspects, refreshes and removes the $agent registration that mcp add wrote as $client",
  async ({ agent, client }) => {
    const home = await createTestTempDirectory(`rea-mcp-add-${client}-`);
    const environment: NodeJS.ProcessEnv = {};
    let kiroConfigPath: string | undefined;
    if (client === "kiro" && platform !== "win32") {
      const profile = join(home, "profile");
      const child = join(profile, "child");
      const link = join(home, "current");
      await mkdir(child, { recursive: true });
      await symlink(child, link);
      environment.KIRO_HOME = `${link}/..`;
      kiroConfigPath = join(profile, "settings", "mcp.json");
    }
    const systemPaths = { gooseSystemConfig: join(home, "goose-system.yaml") };
    const resources = new ArtifactResourceScope();
    const selected = await resolveMcpRegistrationClients(
      {
        agents: [agent],
        global: true,
        cwd: home,
        home,
        platform,
        environment,
        systemPaths,
      },
      resources,
    );
    if (!selected.ok) throw selected.error;
    const row = supportedClients(home, platform, environment, systemPaths).find(
      ({ name }) => name === client,
    );
    if (row === undefined) throw new Error(`${client} has no table row`);
    expect(selected.value.map(({ configPath }) => configPath)).toEqual([
      row.configPath,
    ]);

    const legacy = { command: "npx", args: ["-y", "rea-agents@1.0.0", "mcp"] };
    const [outcome] = await registerMcpClientsOnHost(
      selected.value,
      legacy,
      undefined,
      resources,
    );
    expect(outcome).toMatchObject({
      status: "completed",
      result: { ok: true, value: { status: "configured" } },
    });
    const status = async () =>
      (
        await readClientRegistrationStatuses(home, command[1], {
          platform,
          environment,
          systemPaths,
        })
      ).find((entry) => entry.client === client);

    expect(await status()).toMatchObject({
      config_path: row.configPath,
      command: [legacy.command, ...legacy.args],
      command_identity: "owned",
      state: "stale",
    });
    await expect(
      existingMaintenanceScope(home, command[1] ?? "", environment, {
        platform: HOST_PLATFORM.platform,
        systemPaths,
      }),
    ).resolves.toMatchObject({ clients: [client] });
    await expect(
      inspectClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "update" });
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await status()).toMatchObject({
      command: [...command],
      command_identity: "owned",
    });

    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, platform, systemPaths),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: client, status: "removed" }),
    );
    const remaining = expectResultValue(
      parseClientConfiguration(
        await readFile(kiroConfigPath ?? row.configPath, "utf8"),
        row.format,
      ),
    );
    expect(remaining.servers).not.toHaveProperty("rea");
    if (row.privateProfile !== undefined && platform !== "win32")
      expect((await stat(row.configPath)).mode & 0o777).toBe(0o600);
  },
);

it("registers Amp in settings.jsonc when that is Amp's only settings file", async () => {
  const home = await createTestTempDirectory("rea-amp-jsonc-");
  const directory = join(home, ".config", "amp");
  const jsonc = join(directory, "settings.jsonc");
  await mkdir(directory, { recursive: true });
  await writeFile(jsonc, '{\n  // keep\n  "amp.theme": "dark"\n}\n');
  const resources = new ArtifactResourceScope();
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["amp"],
      global: true,
      cwd: home,
      home,
      platform,
      environment: {},
    },
    resources,
  );
  if (!selected.ok) throw selected.error;
  expect(selected.value[0]?.configPath).toBe(jsonc);
  await registerMcpClientsOnHost(
    selected.value,
    { command: command[0] ?? "", args: command.slice(1) },
    undefined,
    resources,
  );
  const text = await readFile(jsonc, "utf8");
  expect(text).toContain("// keep");
  expect(
    expectResultValue(parseClientConfiguration(text, "amp")).servers,
  ).toHaveProperty("rea");

  await writeFile(join(directory, "settings.json"), "{}\n");
  const row = supportedClients(home, platform, {}).find(
    ({ name }) => name === "amp",
  );
  expect(row?.configPathError).toContain("Both");
  const ambiguous = await resolveMcpRegistrationClients(
    {
      agents: ["amp"],
      global: true,
      cwd: home,
      home,
      platform,
      environment: {},
    },
    resources,
  );
  expect(ambiguous.ok).toBe(false);
});

it.each([
  { client: "cline_vscode_insiders", folder: "Code - Insiders" },
  { client: "cline_vscodium", folder: "VSCodium" },
  { client: "cline_cursor", folder: "Cursor" },
  { client: "cline_windsurf", folder: "Windsurf" },
])(
  "manages Cline's registration in $folder's global storage",
  async ({ client, folder }) => {
    const home = await createTestTempDirectory(`rea-${client}-`);
    const row = supportedClients(home, "linux", {}).find(
      ({ name }) => name === client,
    );
    if (row === undefined) throw new Error(`${client} has no table row`);
    const settings = join(
      home,
      ".config",
      folder,
      "User",
      "globalStorage",
      "saoudrizwan.claude-dev",
      "settings",
    );
    expect(row.configPath).toBe(join(settings, "cline_mcp_settings.json"));
    expect(
      supportedClients(home, "linux", {
        VSCODE_PORTABLE: join(home, "portable"),
      }).find(({ name }) => name === client)?.configPath,
    ).toBe(row.configPath);
    expect(
      supportedClients(home, "linux", {
        VSCODE_PORTABLE: join(home, "portable"),
      }).find(({ name }) => name === "cline_vscode")?.configPath,
    ).toBe(
      join(
        home,
        "portable",
        "user-data",
        "User",
        "globalStorage",
        "saoudrizwan.claude-dev",
        "settings",
        "cline_mcp_settings.json",
      ),
    );
    expect(
      (await detectClients(home, "linux", {})).map(({ name }) => name),
    ).not.toContain(client);
    await mkdir(settings, { recursive: true });
    expect(
      (await detectClients(home, "linux", {})).map(({ name }) => name),
    ).toContain(client);

    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const status = (
      await readClientRegistrationStatuses(home, command[1], {
        platform: "linux",
        environment: {},
      })
    ).find(({ client: name }) => name === client);
    expect(status).toMatchObject({ command_identity: "owned" });
    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, {}, "linux"),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: client, status: "removed" }),
    );
  },
);

it.skipIf(process.platform === "win32").each([
  ["zed", "XDG_CONFIG_HOME", "zed/settings.json"],
  ["zed", "FLATPAK_XDG_CONFIG_HOME", "zed/settings.json"],
  ["zed", "HOME", ".config/zed/settings.json"],
  ["zed", "HOME", ".var/app/dev.zed.Zed/config/zed/settings.json"],
  ["goose", "HOME", ".config/goose/config.yaml"],
  ["goose", "XDG_CONFIG_HOME", "goose/config.yaml"],
] as const)(
  "edits and removes %s through %s symlink parent traversal at %s",
  async (client, variable, relative) => {
    const root = await createTestTempDirectory("rea-client-xdg-home-");
    const selected = join(root, "profile");
    await mkdir(join(selected, "nested"), { recursive: true });
    await symlink(join(selected, "nested"), join(root, "link"), "dir");
    const override = `${root}/link/..`;
    const home = variable === "HOME" ? override : root;
    const environment = { [variable]: override };
    const systemPaths = { gooseSystemConfig: join(root, "system.yaml") };
    const target = join(selected, relative);
    const sibling = join(root, relative);
    const original =
      client === "zed" ? '{"theme":"selected"}\n' : "theme: selected\n";
    const other = original.replace("selected", "other");
    await mkdir(dirname(target), { recursive: true });
    await mkdir(dirname(sibling), { recursive: true });
    await writeFile(target, original);
    await writeFile(sibling, other);
    const row = supportedClients(home, "linux", environment, systemPaths).find(
      ({ name }) => name === client,
    );
    if (row === undefined) throw new Error("Missing client");
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const read = async () =>
      expectResultValue(
        parseClientConfiguration(await readFile(target, "utf8"), row.format),
      );
    expect((await read()).servers).toHaveProperty("rea");
    expect(await readFile(`${target}.rea.backup`, "utf8")).toBe(original);
    expect(await configureClientConfiguration(row, {}, command)).toEqual({
      status: "unchanged",
    });
    const result = await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, "linux", systemPaths),
    );
    expect(result.items).toContainEqual(
      expect.objectContaining({ name: client, status: "removed" }),
    );
    const remaining = await read();
    expect(remaining.servers).not.toHaveProperty("rea");
    expect(remaining.document.theme).toBe("selected");
    expect(await readFile(sibling, "utf8")).toBe(other);
    await expect(lstat(`${sibling}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("selects the Zed configuration a Linux Flatpak Zed reads", async () => {
  const home = await createTestTempDirectory("rea-zed-flatpak-");
  const zed = (env: NodeJS.ProcessEnv = {}) =>
    supportedClients(home, "linux", env).find(({ name }) => name === "zed");
  const native = join(home, ".config", "zed");
  const sandboxed = join(home, ".var", "app", "dev.zed.Zed", "config", "zed");
  expect(zed()?.configPath).toBe(join(native, "settings.json"));
  await mkdir(sandboxed, { recursive: true });
  expect(zed()?.configPath).toBe(join(sandboxed, "settings.json"));
  await mkdir(native, { recursive: true });
  expect(zed()?.configPathError).toContain("cannot tell which Zed");
  await rm(native, { recursive: true });
  await symlink(sandboxed, native, "dir");
  expect(zed()?.configPath).toBe(join(native, "settings.json"));
  await rm(native);
  await mkdir(native, { recursive: true });
  expect(
    zed({ XDG_CONFIG_HOME: join(home, ".var", "app", "dev.zed.Zed", "config") })
      ?.configPath,
  ).toBe(join(sandboxed, "settings.json"));
  expect(
    zed({ FLATPAK_XDG_CONFIG_HOME: join(home, "selected") })?.configPath,
  ).toBe(join(home, "selected", "zed", "settings.json"));
  expect(
    zed({ FLATPAK_XDG_CONFIG_HOME: "relative" })?.configPathError,
  ).toContain("FLATPAK_XDG_CONFIG_HOME is relative");
});

it("keeps MCPorter out of setup detection and doctor until REA registers it", async () => {
  const home = await createTestTempDirectory("rea-mcporter-applicability-");
  const environment = {};
  const row = supportedClients(home, platform, environment).find(
    ({ name }) => name === "mcporter",
  );
  if (row === undefined) throw new Error("mcporter has no table row");
  await mkdir(join(home, ".mcporter"), { recursive: true });
  await writeFile(
    row.configPath,
    `${JSON.stringify({ mcpServers: { peer: { command: "peer" } } })}\n`,
  );
  expect(
    (await detectClients(home, platform, environment)).map(({ name }) => name),
  ).not.toContain("mcporter");
  const statuses = await readClientRegistrationStatuses(home, command[1], {
    platform,
    environment,
  });
  expect(statuses.map(({ client }) => client)).not.toContain("mcporter");
  const selected = await readClientRegistrationStatuses(home, command[1], {
    platform,
    environment,
    selectedClientIds: ["mcporter"],
  });
  expect(selected.find(({ client }) => client === "mcporter")).toMatchObject({
    state: "missing",
  });
});

it("stops uninstall with MCPorter's recovery while its location is unknown", async () => {
  const home = await createTestTempDirectory("rea-mcporter-unknown-uninstall-");
  const environment = { MCPORTER_CONFIG: "config/mcporter.json" };
  const claude = join(home, ".claude.json");
  const original = `${JSON.stringify({ mcpServers: { rea: { command: command[0], args: command.slice(1) } } })}\n`;
  await writeFile(claude, original);
  const uninstall = await runUninstall(
    false,
    systemUninstallHost(home, undefined, environment, platform),
  );
  expect(uninstall.items).toContainEqual(
    expect.objectContaining({
      name: "mcporter",
      status: "failed",
      detail: expect.stringContaining("MCPORTER_CONFIG is relative"),
    }),
  );
  expect(await readFile(claude, "utf8")).toBe(original);
});

it.skipIf(platform === "win32")(
  "setup publishes fx's profile privately and repairs its modes",
  async () => {
    const home = await createTestTempDirectory("rea-fx-private-");
    const row = supportedClients(home, platform, {}).find(
      ({ name }) => name === "fx",
    );
    if (row === undefined) throw new Error("fx has no table row");
    const modes = async () => ({
      directory: (await stat(dirname(row.configPath))).mode & 0o777,
      file: (await stat(row.configPath)).mode & 0o777,
    });
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await modes()).toEqual({ directory: 0o700, file: 0o600 });
    await expect(inspectClientConfiguration(row, {}, command)).resolves.toEqual(
      { status: "already_current" },
    );

    await chmod(row.configPath, 0o644);
    await chmod(dirname(row.configPath), 0o755);
    await expect(
      inspectClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "update" });
    await expect(clientConfigurationAligned(row, {}, command)).resolves.toBe(
      false,
    );
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await modes()).toEqual({ directory: 0o700, file: 0o600 });
    await expect(clientConfigurationAligned(row, {}, command)).resolves.toBe(
      true,
    );

    const target = join(home, "fx-profile");
    await rename(dirname(row.configPath), target);
    await symlink(target, dirname(row.configPath));
    await expect(inspectClientConfiguration(row, {}, command)).resolves.toEqual(
      { status: "already_current" },
    );
  },
);

it.skipIf(platform === "win32")(
  "setup surfaces the private folder handle it could not close",
  async () => {
    const home = await createTestTempDirectory("rea-fx-private-close-");
    const row = supportedClients(home, platform, {}).find(
      ({ name }) => name === "fx",
    );
    if (row === undefined) throw new Error("fx has no table row");
    const originalClose = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if ((await this.handle.stat()).isDirectory())
          throw new Error("fixture private directory close denied");
        return originalClose.call(this);
      });
    try {
      await expect(
        configureClientConfiguration(row, {}, command),
      ).rejects.toMatchObject({ cleanupIncomplete: true });
    } finally {
      close.mockRestore();
    }
  },
);

it.skipIf(platform === "win32")(
  "keeps fx's backups owner-only when its profile file is a link",
  async () => {
    const home = await createTestTempDirectory("rea-fx-private-backup-");
    const row = supportedClients(home, platform, {}).find(
      ({ name }) => name === "fx",
    );
    if (row === undefined) throw new Error("fx has no table row");
    const target = join(home, "private", "mcp.json");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, `${JSON.stringify({ mcpServers: {} })}\n`, {
      mode: 0o644,
    });
    await mkdir(dirname(row.configPath), { recursive: true });
    await chmod(dirname(row.configPath), 0o755);
    await symlink(target, row.configPath);
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const backupMode = async () =>
      (await stat(`${row.configPath}.rea.backup`)).mode & 0o777;
    expect(await backupMode()).toBe(0o600);

    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, {}, platform),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: "fx", status: "removed" }),
    );
    const backups = (await readdir(dirname(row.configPath))).filter((name) =>
      name.startsWith("mcp.json.rea"),
    );
    expect(backups.length).toBeGreaterThan(1);
    for (const name of backups)
      expect(
        (await stat(join(dirname(row.configPath), name))).mode & 0o777,
      ).toBe(0o600);
  },
);

it("reports a Junie registration Junie would not load in doctor and setup", async () => {
  const home = await createTestTempDirectory("rea-junie-policy-");
  const environment = { JUNIE_MCP_DEFAULT_LOCATIONS: "false" };
  const row = supportedClients(home, platform, environment).find(
    ({ name }) => name === "junie",
  );
  if (row === undefined) throw new Error("junie has no table row");
  await mkdir(dirname(row.configPath), { recursive: true });
  await writeFile(
    row.configPath,
    `${JSON.stringify({ mcpServers: { rea: { command: command[0], args: command.slice(1) } } })}\n`,
  );
  const status = (
    await readClientRegistrationStatuses(home, command[1], {
      platform,
      environment,
    })
  ).find(({ client }) => client === "junie");
  expect(status).toMatchObject({
    state: "stale",
    remediation: expect.stringContaining("JUNIE_MCP_DEFAULT_LOCATIONS"),
  });
  await expect(
    inspectClientConfiguration(row, {}, command),
  ).resolves.toMatchObject({ status: "invalid" });
  const scope = await existingMaintenanceScope(
    home,
    command[1] ?? "",
    environment,
    { platform: HOST_PLATFORM.platform },
  );
  expect(scope.clients).not.toContain("junie");
  expect(scope.unresolved).toEqual([
    expect.objectContaining({
      client: "junie",
      remediation: expect.stringContaining("JUNIE_MCP_DEFAULT_LOCATIONS"),
    }),
  ]);
});

it.skipIf(platform === "win32")(
  "reports Goose's effective registration across its read-only layers",
  async () => {
    const home = await createTestTempDirectory("rea-goose-layers-");
    const additional = join(home, "team", "goose.yaml");
    await mkdir(dirname(additional), { recursive: true });
    const lower = "extensions:\n  rea:\n    enabled: false\n";
    await writeFile(additional, lower);
    const environment = { GOOSE_ADDITIONAL_CONFIG_FILES: additional };
    // The system layer is injected so the host's /etc/goose is never read.
    const systemPaths = { gooseSystemConfig: join(home, "system.yaml") };
    const resources = new ArtifactResourceScope();
    const selected = await resolveMcpRegistrationClients(
      {
        agents: ["goose"],
        global: true,
        cwd: home,
        home,
        platform,
        environment,
        systemPaths,
      },
      resources,
    );
    if (!selected.ok) throw selected.error;
    const row = supportedClients(home, platform, environment, systemPaths).find(
      ({ name }) => name === "goose",
    );
    expect(row?.configPaths).toEqual([
      systemPaths.gooseSystemConfig,
      additional,
      row?.configPath,
    ]);
    expect(selected.value[0]).toMatchObject({
      configPaths: row?.configPaths,
    });
    const [outcome] = await registerMcpClientsOnHost(
      selected.value,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
    );
    expect(outcome).toMatchObject({
      status: "completed",
      result: { ok: true },
    });
    const inspections = await readClientRegistrationInspections(
      home,
      command[1],
      { platform, environment, systemPaths },
    );
    expect(
      inspections.find(({ status }) => status.client === "goose"),
    ).toMatchObject({ activation: "disabled", status: { state: "stale" } });
    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, platform, systemPaths),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: "goose", status: "removed" }),
    );
    expect(await readFile(additional, "utf8")).toBe(lower);
  },
);

it("selects Goose's user path and its read-only layers in native order", () => {
  const xdg = "/fixture/alias/../config";
  const user = `${xdg}/goose/config.yaml`;
  const unix = supportedClients("/fixture/home", "linux", {
    XDG_CONFIG_HOME: xdg,
    GOOSE_ADDITIONAL_CONFIG_FILES: `${user}:/fixture/team.yaml`,
  }).find(({ name }) => name === "goose");
  expect(unix?.configPath).toBe(user);
  expect(unix?.configPaths).toEqual([
    "/etc/goose/config.yaml",
    "/fixture/team.yaml",
    user,
  ]);

  const windowsGoose = (env: NodeJS.ProcessEnv) =>
    supportedClients("C:\\Users\\fixture", "win32", {
      APPDATA: "C:\\Users\\fixture\\AppData\\Roaming",
      PROGRAMDATA: "C:\\ProgramData",
      ...env,
    }).find(({ name }) => name === "goose");
  const windows = windowsGoose({
    GOOSE_PATH_ROOT: "\\current-drive-only",
    GOOSE_ADDITIONAL_CONFIG_FILES:
      '"C:\\Team Config\\a;b.yaml";C:\\Team\\goose.yaml',
  });
  expect(windows?.configPath).toBe(
    "C:\\Users\\fixture\\AppData\\Roaming\\Block\\goose\\config\\config.yaml",
  );
  expect(windows?.configPaths).toEqual([
    "C:\\ProgramData\\goose\\config.yaml",
    "C:\\Team Config\\a;b.yaml",
    "C:\\Team\\goose.yaml",
    windows?.configPath,
  ]);
  expect(windowsGoose({ GOOSE_PATH_ROOT: "D:\\selected" })?.configPath).toBe(
    "D:\\selected\\config\\config.yaml",
  );
  expect(
    windowsGoose({ GOOSE_ADDITIONAL_CONFIG_FILES: "\\team\\goose.yaml" })
      ?.configPathError,
  ).toContain("\\team\\goose.yaml, which has no drive");
});

it.skipIf(platform === "win32")(
  "refreshes Goose's environment through setup without losing inherited or aliased settings",
  async () => {
    const { team, row } = await gooseFixture("rea-goose-environment-");
    await mkdir(dirname(row.configPath), { recursive: true });

    const launcher = gooseLauncherYaml();

    await writeFile(
      team,
      'extensions:\n  rea:\n    envs:\n      TEAM_SETTING: "1"\n',
    );
    await writeFile(row.configPath, launcher);
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await readGooseUserEntry(row.configPath)).not.toHaveProperty("envs");

    await writeFile(team, "{}\n");
    await writeFile(row.configPath, `${launcher}    env:\n      KEEP: "1"\n`);
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await readGooseUserEntry(row.configPath)).toMatchObject({
      envs: { KEEP: "1" },
    });
    expect(await readGooseUserEntry(row.configPath)).not.toHaveProperty("env");

    await expect(
      configureClientConfiguration(
        row,
        { REA_ANALYSIS_PROVIDER: "ghidra" },
        command,
      ),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await readGooseUserEntry(row.configPath)).toMatchObject({
      envs: { KEEP: "1", REA_ANALYSIS_PROVIDER: "ghidra" },
    });

    await writeFile(
      team,
      'extensions:\n  rea:\n    envs:\n      TEAM_SETTING: "1"\n',
    );
    await writeFile(row.configPath, launcher);
    await expect(
      configureClientConfiguration(
        row,
        { REA_ANALYSIS_PROVIDER: "ghidra" },
        command,
      ),
    ).resolves.toMatchObject({ status: "configured" });
    expect((await readGooseUserEntry(row.configPath))?.envs).toEqual({
      TEAM_SETTING: "1",
      REA_ANALYSIS_PROVIDER: "ghidra",
    });

    await writeFile(team, 'extensions:\n  rea:\n    env:\n      KEEP: "1"\n');
    await writeFile(row.configPath, launcher);
    await expect(
      configureClientConfiguration(
        row,
        { REA_ANALYSIS_PROVIDER: "ghidra" },
        command,
      ),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await readGooseUserEntry(row.configPath)).toMatchObject({
      env: { KEEP: "1", REA_ANALYSIS_PROVIDER: "ghidra" },
    });
    expect(await readGooseUserEntry(row.configPath)).not.toHaveProperty("envs");
    await expect(
      inspectClientConfiguration(
        row,
        { REA_ANALYSIS_PROVIDER: "ghidra" },
        command,
      ),
    ).resolves.toEqual({ status: "already_current" });
  },
);

it.skipIf(platform === "win32")(
  "raises a short inherited Goose timeout in the user entry and leaves a sufficient one inherited",
  async () => {
    const { team, row } = await gooseFixture("rea-goose-timeout-");
    await mkdir(dirname(row.configPath), { recursive: true });
    const launcher = gooseLauncherYaml();

    await writeFile(team, "extensions:\n  rea:\n    timeout: 300\n");
    await writeFile(row.configPath, launcher);
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    expect(await readGooseUserEntry(row.configPath)).toMatchObject({
      timeout: 450,
    });
    await expect(inspectClientConfiguration(row, {}, command)).resolves.toEqual(
      { status: "already_current" },
    );

    await writeFile(team, "extensions:\n  rea:\n    timeout: 600\n");
    await writeFile(row.configPath, launcher);
    await configureClientConfiguration(row, {}, command);
    expect(await readGooseUserEntry(row.configPath)).not.toHaveProperty(
      "timeout",
    );
  },
);

it.skipIf(platform === "win32")(
  "mcp add follows Goose's selected root and leaves the inherited env alias in force",
  async () => {
    const { home, team, environment, systemPaths } = await gooseFixture(
      "rea-goose-add-alias-",
    );
    await writeFile(
      team,
      'extensions:\n  rea:\n    timeout: 450\n    env:\n      KEEP: "1"\n',
    );
    const branch = join(home, "branch");
    const physical = join(home, "physical");
    const alias = join(branch, "alias");
    const physicalChild = join(physical, "child");
    const actual = join(physical, "selected", "config", "config.yaml");
    const lexical = join(branch, "selected", "config", "config.yaml");
    await mkdir(physicalChild, { recursive: true });
    await mkdir(dirname(actual), { recursive: true });
    await mkdir(dirname(lexical), { recursive: true });
    await symlink(physicalChild, alias);
    await writeFile(actual, "model: caller-selected\n");
    await writeFile(lexical, "model: unrelated\n");
    const rooted = { ...environment, GOOSE_PATH_ROOT: `${alias}/../selected` };
    const resources = new ArtifactResourceScope();
    const selected = await resolveMcpRegistrationClients(
      {
        agents: ["goose"],
        global: true,
        cwd: home,
        home,
        platform,
        environment: rooted,
        systemPaths,
      },
      resources,
    );
    if (!selected.ok) throw selected.error;
    const [outcome] = await registerMcpClientsOnHost(
      selected.value,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
    );
    expect(outcome).toMatchObject({
      status: "completed",
      result: { ok: true },
    });
    expect(
      parseGooseConfigurationYaml(await readFile(actual, "utf8")),
    ).toMatchObject({
      model: "caller-selected",
      extensions: { rea: { cmd: command[0], args: command.slice(1) } },
    });
    expect(await readFile(lexical, "utf8")).toBe("model: unrelated\n");
    expect(await readFile(`${actual}.rea.backup`, "utf8")).toBe(
      "model: caller-selected\n",
    );
    const inspections = await readClientRegistrationInspections(
      home,
      command[1],
      { platform, environment: rooted, systemPaths },
    );
    expect(
      inspections.find(({ status }) => status.client === "goose"),
    ).toMatchObject({ activation: "enabled", status: { state: "aligned" } });
  },
);

it.skipIf(platform === "win32")(
  "keeps Goose's user registration while a read-only layer would stay enabled",
  async () => {
    const { home, team, row, environment, systemPaths } = await gooseFixture(
      "rea-goose-uninstall-",
    );
    await writeFile(team, gooseLauncherYaml());
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const before = await readFile(row.configPath, "utf8");
    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, platform, systemPaths),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: "goose", status: "failed" }),
    );
    expect(await readFile(row.configPath, "utf8")).toBe(before);
  },
);

it.skipIf(platform === "win32")(
  "reads an administrator's system layer without requiring the caller to own it",
  async () => {
    const { home, row, environment, systemPaths } = await gooseFixture(
      "rea-goose-system-owner-",
    );
    const system = systemPaths.gooseSystemConfig;
    await writeFile(system, `${gooseLauncherYaml()}    enabled: false\n`);
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const fileSystem: UninstallFileSystem = {
      ...uninstallFileSystem,
      stat: async (path) => {
        const stats = await lstat(path);
        if (path === system) stats.uid += 1;
        return stats;
      },
      realpath,
    };
    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, fileSystem, environment, platform, systemPaths),
    );
    expect(uninstall.items).toContainEqual(
      expect.objectContaining({ name: "goose", status: "removed" }),
    );
  },
);

it.skipIf(platform === "win32")(
  "keeps a timeout and activation only a lower Goose layer declares",
  async () => {
    const { team, row } = await gooseFixture("rea-goose-inherited-policy-");
    await writeFile(
      team,
      "extensions:\n  rea:\n    timeout: 900\n    enabled: false\n",
    );
    await mkdir(dirname(row.configPath), { recursive: true });
    await writeFile(row.configPath, gooseLauncherYaml());
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const entry = await readGooseUserEntry(row.configPath);
    expect(entry).not.toHaveProperty("timeout");
    expect(entry).not.toHaveProperty("enabled");
    await expect(inspectClientConfiguration(row, {}, command)).resolves.toEqual(
      { status: "already_current" },
    );
  },
);

it.skipIf(platform === "win32")(
  "ignores an invalid environment map a higher Goose layer replaces",
  async () => {
    const { home, team, row, environment, systemPaths } = await gooseFixture(
      "rea-goose-shadowed-environment-",
    );
    await writeFile(
      team,
      "extensions:\n  rea:\n    envs:\n      REA_LOG_LEVEL: verbose\n",
    );
    await mkdir(dirname(row.configPath), { recursive: true });
    await writeFile(
      row.configPath,
      `${gooseLauncherYaml()}    timeout: 450\n    envs:\n      REA_LOG_LEVEL: info\n`,
    );
    const inspections = await readClientRegistrationInspections(
      home,
      command[1],
      { platform, environment, systemPaths },
    );
    expect(
      inspections.find(({ status }) => status.client === "goose"),
    ).toMatchObject({ activation: "enabled", status: { state: "aligned" } });
  },
);

it.skipIf(platform === "win32")(
  "reports REA's registration that only a read-only Goose layer defines",
  async () => {
    const { home, team, row, environment, systemPaths } = await gooseFixture(
      "rea-goose-lower-only-",
    );
    await writeFile(team, gooseLauncherYaml());
    const uninstall = () =>
      runUninstall(
        false,
        systemUninstallHost(
          home,
          undefined,
          environment,
          platform,
          systemPaths,
        ),
      );
    const retained = expect.objectContaining({
      name: "goose",
      status: "failed",
      detail: expect.stringContaining("read-only configuration layer"),
    });
    await expect(uninstall()).resolves.toMatchObject({
      status: "failed",
      items: expect.arrayContaining([retained]),
    });
    await mkdir(dirname(row.configPath), { recursive: true });
    await writeFile(row.configPath, "extensions: {}\n");
    await expect(uninstall()).resolves.toMatchObject({
      status: "failed",
      items: expect.arrayContaining([retained]),
    });
    await writeFile(
      row.configPath,
      "extensions:\n  rea:\n    envs:\n      KEEP: '1'\n",
    );
    await expect(uninstall()).resolves.toMatchObject({
      status: "failed",
      items: expect.arrayContaining([retained]),
    });
    expect(await readFile(team, "utf8")).toContain("rea:");
    await writeFile(row.configPath, "extensions: {}\n");
    await writeFile(team, "extensions:\n  rea:\n    enabled: false\n");
    await expect(uninstall()).resolves.toMatchObject({ status: "complete" });
  },
);

it.skipIf(platform === "win32")(
  "stops uninstall before any removal when a lower Goose layer is unreadable",
  async () => {
    const { home, team, environment, systemPaths } = await gooseFixture(
      "rea-goose-lower-unreadable-",
    );
    await writeFile(team, "extensions: [\n");
    const codex = join(home, ".codex", "config.toml");
    await mkdir(dirname(codex), { recursive: true });
    const registration = `[mcp_servers.rea]\ncommand = ${JSON.stringify(command[0])}\nargs = ${JSON.stringify(command.slice(1))}\n`;
    await writeFile(codex, registration);
    const uninstall = await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, platform, systemPaths),
    );
    expect(uninstall).toMatchObject({
      status: "failed",
      items: expect.arrayContaining([
        expect.objectContaining({ name: "goose", status: "failed" }),
      ]),
    });
    expect(await readFile(codex, "utf8")).toBe(registration);
  },
);

const gooseLauncherYaml = () =>
  `extensions:\n  rea:\n    type: stdio\n    cmd: ${JSON.stringify(command[0])}\n    args: ${JSON.stringify(command.slice(1))}\n`;

const readGooseUserEntry = async (path: string) =>
  (
    clientConfigurationRecordSchema.parse(
      parseGooseConfigurationYaml(await readFile(path, "utf8")),
    ).extensions as Record<string, Record<string, unknown>>
  ).rea;

const gooseFixture = async (prefix: string) => {
  const home = await createTestTempDirectory(prefix);
  const team = join(home, "team.yaml");
  const environment = { GOOSE_ADDITIONAL_CONFIG_FILES: team };
  const systemPaths = { gooseSystemConfig: join(home, "system.yaml") };
  const row = supportedClients(home, platform, environment, systemPaths).find(
    ({ name }) => name === "goose",
  );
  if (row === undefined) throw new Error("Goose has no table row");
  return { home, team, row, environment, systemPaths };
};

it.skipIf(HOST_PLATFORM.platform === "win32")(
  "secures a private profile on this host when setup targets another platform",
  async () => {
    const home = await createTestTempDirectory("rea-private-profile-host-");
    const row = supportedClients(home, HOST_PLATFORM.platform, {
      HOME: home,
    }).find(({ name }) => name === "fx");
    if (row?.privateProfile === undefined)
      throw new Error("fx has no private profile row");
    await expect(
      configureClientConfiguration(row, {}, command),
    ).resolves.toMatchObject({ status: "configured" });
    const directory = dirname(row.configPath);
    await chmod(row.configPath, 0o644);
    await chmod(directory, 0o755);

    await expect(
      configureClientConfiguration(row, {}, command, undefined, "win32"),
    ).resolves.toMatchObject({ status: "configured" });
    expect((await stat(row.configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  },
);

import { expectResultValue } from "../../support/expectResultValue.js";
import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readEffectiveClientRegistrationConfiguration } from "../../../src/application/ClientConfigurationFiles.js";
import { parseClientConfiguration } from "../../../src/application/ClientConfigurationDocument.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { detectClients } from "../../fixtures/setupClientDetection.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { writeProjectConfiguration } from "../../fixtures/projectRegistration.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  clientConfigurationFile,
  clientRegistrationStatus,
} from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const piStatus = (home: string) => clientRegistrationStatus(home, "pi");

const piPath = (
  home: string,
  platform: NodeJS.Platform,
  env: Parameters<typeof supportedClients>[2],
) => supportedClients(home, platform, env).find(({ name }) => name === "pi");

const command = currentClientRegistrationCommand();

const piLauncherEntry = (argv: readonly string[]) => ({
  command: argv[0],
  args: argv.slice(1),
});

const piConfiguration = (rea: unknown) =>
  JSON.stringify({ mcpServers: { rea } });

const writePiProjectServers = async (
  projectDirectory: string,
  servers: Record<string, unknown>,
): Promise<string> => {
  const path = resolve(projectDirectory, ".pi", "mcp.json");
  await writeProjectConfiguration(path, { mcpServers: servers });
  return path;
};

describe("Pi user configuration paths", () => {
  it.each([
    [undefined, "/home/a/.pi/agent"],
    ["", "/home/a/.pi/agent"],
    ["/custom/agent", "/custom/agent"],
    ["~", "/home/a"],
    ["~/custom/agent", "/home/a/custom/agent"],
    ["agent", "agent"],
    ["./agent", "./agent"],
    [" agent ", " agent "],
    ["~other/agent", "~other/agent"],
    ["file:///custom/agent%20dir", "/custom/agent dir"],
    ["/mnt/c/agent", "/mnt/c/agent"],
  ])(
    "uses Pi's agent directory for %s, independently of OMP",
    (override, expected) => {
      const client = piPath("/home/a", "linux", {
        PI_CODING_AGENT_DIR: override,
        OMP_PROFILE: "work",
        PI_PROFILE: "legacy",
        PI_CONFIG_DIR: ".omp-other",
      });
      expect(client?.markerPath).toBe(expected);
      expect(client?.configPath).toBe(posix.join(expected, "mcp.json"));
    },
  );

  it.each([
    [undefined, "C:\\Users\\a\\.pi\\agent"],
    ["", "C:\\Users\\a\\.pi\\agent"],
    ["~", "C:\\Users\\a"],
    ["~/agent", "C:\\Users\\a\\agent"],
    ["~\\agent", "C:\\Users\\a\\agent"],
    ["C:\\custom\\agent", "C:\\custom\\agent"],
    ["/c/custom/agent", "C:\\custom\\agent"],
    ["/mnt/c/custom/agent", "C:\\custom\\agent"],
    ["/cygdrive/c/custom/agent", "C:\\custom\\agent"],
    ["/c", "C:\\"],
    ["//server/share/agent", "//server/share/agent"],
    ["\\\\server\\share\\agent", "\\\\server\\share\\agent"],
    ["agent", "agent"],
    ["file:///C:/custom/agent%20dir", "C:\\custom\\agent dir"],
    ["file://server/share/agent", "\\\\server\\share\\agent"],
  ])("normalizes Windows Pi override %s", (override, expected) => {
    const client = piPath("C:\\Users\\a", "win32", {
      PI_CODING_AGENT_DIR: override,
    });
    expect(client?.markerPath).toBe(expected);
    expect(client?.configPath).toBe(
      `${expected.replace(/[\\/]+$/u, "").replaceAll("/", "\\")}\\mcp.json`,
    );
  });

  it("reports malformed file URLs instead of silently choosing the default", async () => {
    const home = await createTestTempDirectory("rea-pi-invalid-path-");
    const client = piPath(home, "linux", {
      PI_CODING_AGENT_DIR: "file:///agent%2fdir",
    });
    expect(client).toMatchObject({
      configPath: "file:///agent%2fdir",
      configPathError: expect.stringContaining("PI_CODING_AGENT_DIR"),
    });
    if (client === undefined) throw new Error("missing Pi client");
    expect(await configureClientConfiguration(client)).toEqual({
      status: "failed",
      reason: "path",
    });
    expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("PI_CODING_AGENT_DIR"),
    });
    expect(
      await detectClients(home, "linux", {
        PI_CODING_AGENT_DIR: "file:///agent%2fdir",
      }),
    ).toEqual([]);
  });

  it("detects the normalized override marker without needing mcp.json", async () => {
    const home = await createTestTempDirectory("rea-pi-detection-");
    await mkdir(join(home, "custom-agent"));
    const detected = await detectClients(home, process.platform, {
      PI_CODING_AGENT_DIR: "~/custom-agent",
    });
    expect(detected.find(({ name }) => name === "pi")?.configPath).toBe(
      join(home, "custom-agent", "mcp.json"),
    );
  });
});

const piClient = async () => {
  const home = await createTestTempDirectory("rea-pi-config-");
  const client = piPath(home, process.platform, {});
  if (client?.markerPath === undefined) throw new Error("missing Pi client");
  await mkdir(client.markerPath, { recursive: true });
  return clientConfigurationFile(home, client, command);
};

const trustPiProject = async (home: string, projectDir: string) => {
  const agentDir = join(home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "trust.json"),
    JSON.stringify({ [resolve(projectDir)]: true }),
  );
};

const openTrustedProject = async (home: string) => {
  const directory = await createTestTempDirectory("rea-pi-project-");
  vi.spyOn(process, "cwd").mockReturnValue(directory);
  await trustPiProject(home, directory);
  return directory;
};

describe("Pi registration semantics", () => {
  it.each([false, true])(
    "preserves an explicit enabled setting (%s) and reports how to enable a disabled server",
    async (enabled) => {
      const { home, write, read, setup } = await piClient();
      await write(
        piConfiguration({ ...piLauncherEntry(command), enabled, timeout: 45 }),
      );

      const environment = { REA_GHIDRA_STARTUP_TIMEOUT_MS: "17000" };
      expect(await setup(environment)).toMatchObject({ status: "configured" });
      const saved = await read();
      expect(JSON.parse(saved).mcpServers.rea).toMatchObject({
        enabled,
        timeout: 45,
        env: environment,
      });
      expect(await setup(environment)).toEqual({ status: "unchanged" });
      expect(await read()).toBe(saved);

      const status = await piStatus(home);
      if (!enabled)
        expect(status).toMatchObject({
          state: "stale",
          remediation: "Open /mcp in Pi and enable the REA server.",
        });
    },
  );

  it("reports a missing launcher before advising how to enable Pi's server", async () => {
    const { home, write } = await piClient();
    const script = join(
      home,
      "npm-cache",
      "_npx",
      "af752b90495482d7",
      "node_modules",
      "rea-agents",
      "scripts",
      "rea.mjs",
    );
    await write(
      piConfiguration({
        ...piLauncherEntry([process.execPath, script, "mcp"]),
        enabled: false,
      }),
    );

    const status = await piStatus(home);
    expect(status).toMatchObject({ state: "stale", command_identity: "owned" });
    expect(status?.remediation).toMatch(
      /npx cache entry that npm has removed.*Open \/mcp in Pi and enable the REA server\./u,
    );
  });

  it("preserves unrelated content and OMP-only lists during setup, repeat, and uninstall", async () => {
    const { home, write, read, readBackup, setup, uninstall } =
      await piClient();
    const original = `{"autoEnableCodemode": false,
  "mcpServers": { "other": { "command": "other-server" } },
  "enabledServers": ["other"],
  "disabledServers": ["rea", "other"]
}\n`;
    await write(original);
    expect(await setup()).toMatchObject({ status: "configured" });
    expect(await readBackup()).toBe(original);
    const configured = await read();
    expect(JSON.parse(configured)).toEqual({
      autoEnableCodemode: false,
      mcpServers: {
        other: { command: "other-server" },
        rea: {
          type: "stdio",
          command: command[0],
          args: command.slice(1),
        },
      },
      enabledServers: ["other"],
      disabledServers: ["rea", "other"],
    });
    expect(await setup()).toEqual({
      status: "unchanged",
    });
    expect(await read()).toBe(configured);
    expect(await piStatus(home)).toMatchObject({ state: "aligned" });
    expect((await uninstall()).status).toBe("removed");
    expect(JSON.parse(await read())).toEqual(JSON.parse(original));
    expect(await readBackup()).toBe(original);
  });

  it.each([
    [undefined, true, "aligned"],
    ["stdio", true, "aligned"],
    ["http", true, "invalid"],
    ["streamable-http", true, "invalid"],
    ["sse", true, "invalid"],
    [undefined, false, "stale"],
    ["stdio", false, "stale"],
  ])(
    "doctor handles type %s and enabled %s despite foreign activation settings",
    async (type, enabled, state) => {
      const { home, write } = await piClient();
      await write(
        JSON.stringify({
          mcpServers: {
            rea: {
              command: command[0],
              args: command.slice(1),
              type,
              enabled,
              disabled: true,
            },
          },
          enabledServers: ["rea"],
        }),
      );
      expect(await piStatus(home)).toMatchObject({
        state,
      });
    },
  );
});

describe("Pi strict JSON parsing", () => {
  it.each([
    [
      "a comment",
      `{ // Pi loads strict JSON only\n"mcpServers": { "other": { "command": "other" } }\n}\n`,
    ],
    [
      "a trailing comma",
      `{"mcpServers": { "other": { "command": "other" }, },}\n`,
    ],
    [
      "a BOM before valid JSON",
      `\uFEFF{"mcpServers": { "other": { "command": "other" } }}\n`,
    ],
    ["empty text", ""],
    ["whitespace only", "\n \t\r\n"],
    ["a BOM only", "\uFEFF"],
  ])(
    "rejects an existing Pi configuration with %s before any mutation",
    async (_description, original) => {
      const { home, client, write, read, expectNoBackup, inspect, uninstall } =
        await piClient();
      await write(original);
      expect(parseClientConfiguration(original, "pi").ok).toBe(false);
      expect(await inspect()).toMatchObject({ status: "invalid" });
      expect(await configureClientConfiguration(client, {})).toEqual({
        status: "failed",
        reason: "readback",
      });
      expect(await read()).toBe(original);
      await expectNoBackup();
      expect(await piStatus(home)).toMatchObject({ state: "invalid" });
      expect(await uninstall()).toMatchObject({
        name: "pi",
        status: "failed",
        detail: expect.stringContaining("not valid JSON"),
      });
      expect(await read()).toBe(original);
      await expectNoBackup();
    },
  );

  it("initializes a missing Pi configuration as valid strict JSON without a backup", async () => {
    const { home, client, read, expectNoBackup, inspect, setup, uninstall } =
      await piClient();
    await expect(readFile(client.configPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await inspect()).toEqual({
      status: "create",
    });
    expect(await setup()).toMatchObject({ status: "configured" });
    const created = await read();
    expect(() => JSON.parse(created)).not.toThrow();
    expect(JSON.parse(created)).toEqual({
      mcpServers: {
        rea: {
          type: "stdio",
          command: command[0],
          args: command.slice(1),
        },
      },
    });
    await expectNoBackup();
    expect(await setup()).toEqual({
      status: "unchanged",
    });
    expect(await read()).toBe(created);
    expect(await piStatus(home)).toMatchObject({ state: "aligned" });
    expect(await uninstall()).toMatchObject({
      name: "pi",
      status: "removed",
    });
    expect(JSON.parse(await read())).toEqual({
      mcpServers: {},
    });
  });

  it("keeps JSONC tolerance for other dialects while Pi rejects the same text", () => {
    const jsonc = `\uFEFF{\n  // A comment Pi rejects but OpenCode keeps.\n  "mcp": { "other": { "type": "local" }, },\n}\n`;
    expect(
      expectResultValue(parseClientConfiguration(jsonc, "opencode")).servers,
    ).toEqual({
      other: { type: "local" },
    });
    expect(
      expectResultValue(parseClientConfiguration("", "opencode")).document,
    ).toEqual({});
    expect(
      expectResultValue(parseClientConfiguration("\uFEFF", "opencode"))
        .document,
    ).toEqual({});
    expect(parseClientConfiguration(jsonc, "pi").ok).toBe(false);
    expect(parseClientConfiguration("", "pi").ok).toBe(false);
    expect(parseClientConfiguration("\uFEFF", "pi").ok).toBe(false);
  });
});

const expectedPiProjectStatus = (state: string, configPath: string) => ({
  client: "pi",
  state,
  scope: "project",
  config_path: configPath,
});

const current = piLauncherEntry(command);
const packageRunner = (reference: string) =>
  piLauncherEntry(["npx", "-y", reference, "mcp"]);
const userSetupOnly = "REA setup writes only user-level";

interface PiScopeCase {
  readonly name: string;
  readonly user?: unknown;
  readonly project: unknown;
  readonly source: "user" | "project";
  readonly status: Readonly<Record<string, unknown>>;
  readonly names?: readonly ("user" | "project")[];
  readonly remediation?: readonly string[];
  readonly omits?: readonly string[];
}

it.each<PiScopeCase>([
  {
    name: "a project registration alone",
    project: current,
    source: "project",
    status: { state: "aligned", remediation: null },
  },
  {
    name: "a project replacement over an invalid stale user row",
    user: {
      ...packageRunner("rea-agents@1.0.0"),
      env: { REA_GHIDRA_STARTUP_TIMEOUT_MS: "bad" },
    },
    project: current,
    source: "project",
    status: { state: "aligned" },
  },
  {
    name: "a project replacement without a launcher",
    user: current,
    project: { type: "stdio", env: { CALLER: "retained" } },
    source: "project",
    status: { state: "invalid" },
    remediation: ["command"],
  },
  {
    name: "a project replacement with a foreign transport",
    user: { ...current, type: "stdio" },
    project: { ...current, type: "http" },
    source: "project",
    status: { state: "invalid", command_identity: "owned" },
    names: ["project"],
    remediation: ["native transport"],
  },
  {
    name: "project flags over an owned launcher",
    user: current,
    project: { enabled: false },
    source: "project",
    status: { state: "stale" },
    remediation: [`${userSetupOnly} client configuration`],
    omits: ["Run rea setup"],
  },
  {
    name: "project flags with an invalid environment",
    user: { ...current, enabled: true },
    project: {
      enabled: true,
      env: { REA_GHIDRA_STARTUP_TIMEOUT_MS: "invalid-number" },
    },
    source: "project",
    status: { state: "invalid" },
  },
  {
    name: "project flags without a user registration",
    project: { enabled: true },
    source: "project",
    status: { state: "invalid" },
    remediation: [
      `${userSetupOnly} configuration and does not modify project-scoped configuration`,
    ],
  },
  {
    name: "project flags over an invalid user environment",
    user: {
      ...packageRunner("rea-agents@1.0.0"),
      env: { REA_GHIDRA_PROGRAM_NAME: "sample" },
    },
    project: { enabled: true },
    source: "user",
    status: { state: "invalid" },
    names: ["user"],
  },
  {
    name: "project flags over an invalid user row",
    user: { command: 123 },
    project: { enabled: false },
    source: "user",
    status: { state: "invalid" },
    omits: [userSetupOnly],
  },
  {
    name: "project flags over a foreign user transport",
    user: { ...current, type: "http" },
    project: { enabled: true },
    source: "user",
    status: { state: "invalid", command_identity: "owned" },
    remediation: ["native transport"],
  },
  {
    name: "project flags over an old user package",
    user: packageRunner("rea-agents@1.0.0"),
    project: { enabled: true },
    source: "project",
    status: { state: "stale", launcher_scope: "user" },
    names: [],
    remediation: ["rea setup --client pi"],
  },
  ...[
    { reference: "rea-agents@1.0.0", repair: ["rea setup --client pi"] },
    { reference: "rea-agents", repair: ["Run rea setup"] },
    { reference: "other-package", repair: [] },
  ].map(({ reference, repair }) => ({
    name: `a project that disables the user package ${reference}`,
    user: packageRunner(reference),
    project: { enabled: false },
    source: "project" as const,
    status: { state: "stale", launcher_scope: "user" },
    names:
      repair.length === 0
        ? (["user", "project"] as const)
        : (["project"] as const),
    remediation: repair,
  })),
])(
  "Pi reports $name",
  async ({
    user,
    project,
    source,
    status: expected,
    names,
    remediation = [],
    omits = [],
  }) => {
    const { home, client, write } = await piClient();
    const directory = await openTrustedProject(home);
    if (user !== undefined) await write(piConfiguration(user));
    const paths = {
      user: client.configPath,
      project: await writePiProjectServers(directory, { rea: project }),
    };
    const status = await piStatus(home);
    expect(status).toMatchObject({ config_path: paths[source], ...expected });
    expect(status?.scope).toBe(source === "project" ? "project" : undefined);
    for (const text of remediation) expect(status?.remediation).toContain(text);
    for (const text of omits) expect(status?.remediation).not.toContain(text);
    for (const scope of names ?? [])
      expect(status?.remediation).toContain(paths[scope]);
    if (source === "user" || names?.length === 0)
      expect(status?.remediation).not.toContain(paths.project);
  },
);

it.runIf(process.platform === "win32")(
  "keeps one user source when a project config aliases PI_CODING_AGENT_DIR",
  async () => {
    const home = await createTestTempDirectory("rea-pi-case-home-");
    const projectDirectory = await createTestTempDirectory("rea-pi-case-cwd-");
    await writePiProjectServers(projectDirectory, {
      rea: piLauncherEntry(command),
    });
    const matchingPi = piPath(home, "win32", {
      PI_CODING_AGENT_DIR: join(projectDirectory.toLowerCase(), ".pi"),
    });
    if (matchingPi === undefined) throw new Error("missing Pi client");
    expect(
      await readEffectiveClientRegistrationConfiguration(
        matchingPi,
        undefined,
        "win32",
        { projectDirectory },
      ),
    ).toMatchObject({
      ok: true,
      value: { scope: "user", launcherScope: "user" },
    });
  },
);

describe("Pi project-scoped package launcher repair", () => {
  it.each([
    { version: "1.0.0", enabled: true },
    { version: PRODUCT_IDENTITY.packageVersion, enabled: true },
    { version: "1.0.0", enabled: false },
  ])(
    "advises migrating a package runner at version $version with enabled=$enabled",
    async ({ version, enabled }) => {
      const { home } = await piClient();
      const projectDir = await openTrustedProject(home);

      const reference = `rea-agents@${version}`;
      const staleCommand = ["npx", "-y", reference, "mcp"];

      const projectConfigPath = await writePiProjectServers(projectDir, {
        rea: {
          command: staleCommand[0],
          args: staleCommand.slice(1),
          enabled,
        },
      });

      const status = await piStatus(home);
      expect(status).toMatchObject(
        expectedPiProjectStatus("stale", projectConfigPath),
      );
      expect(status?.remediation).toContain(
        `Replace the launcher in ${projectConfigPath} with the installed JavaScript runtime and REA entry script`,
      );
      expect(status?.remediation).toContain(reference);
      expect(status?.remediation).toContain("rea setup --client pi");
      if (!enabled)
        expect(status?.remediation).toContain(
          `Update or remove the rea registration in ${projectConfigPath}`,
        );
      else {
        await writeFile(
          projectConfigPath,
          JSON.stringify({
            mcpServers: {
              rea: { command: command[0], args: command.slice(1), enabled },
            },
          }),
        );
        expect(await piStatus(home)).toMatchObject({
          state: "aligned",
          scope: "project",
          remediation: null,
        });
      }
    },
  );
});

describe("Pi project-scoped fallback on sibling servers", () => {
  it("falls back to user missing when project file only has sibling servers", async () => {
    const home = await createTestTempDirectory("rea-pi-sibling-only-home-");
    const projectDir = await openTrustedProject(home);

    await writePiProjectServers(projectDir, {
      other: { command: "other-cmd" },
    });

    const status = await piStatus(home);
    const client = supportedClients(home, HOST_PLATFORM.platform).find(
      ({ name }) => name === "pi",
    );
    expect(status).toMatchObject({
      client: "pi",
      state: "missing",
      scope: "user",
      config_path: client?.configPath,
    });
    expect(status?.remediation).toContain(
      "Run rea setup --client pi to add the REA registration",
    );
  });
});

describe("Pi project trust enforcement", () => {
  it("does not select project configuration when Pi project trust is untrusted or unknown", async () => {
    const { home, client, write } = await piClient();
    const projectDir = await createTestTempDirectory("rea-pi-untrusted-");
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);

    const alignedCommand = command;
    await write(piConfiguration(piLauncherEntry(alignedCommand)));

    const projectConfigPath = await writePiProjectServers(projectDir, {
      rea: { enabled: false },
    });

    const status = await piStatus(home);
    expect(status).toMatchObject({
      client: "pi",
      state: "aligned",
      scope: "user",
      config_path: client.configPath,
    });

    await trustPiProject(home, projectDir);
    const trustedPiStatus = await piStatus(home);
    expect(trustedPiStatus).toMatchObject(
      expectedPiProjectStatus("stale", projectConfigPath),
    );
  });
});

describe("Pi project trust error handling", () => {
  it("preserves named trust failures in doctor when trust.json is malformed", async () => {
    const { home, write } = await piClient();
    const alignedCommand = command;
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await write(piConfiguration(piLauncherEntry(alignedCommand)));

    const projectDir = await createTestTempDirectory("rea-pi-malformed-trust-");
    await writePiProjectServers(projectDir, {
      rea: piLauncherEntry(alignedCommand),
    });

    const trustPath = join(home, ".pi", "agent", "trust.json");
    await writeFile(trustPath, "{ malformed_json");

    vi.spyOn(process, "cwd").mockReturnValue(projectDir);

    const status = await piStatus(home);
    expect(status).toMatchObject(expectedPiProjectStatus("invalid", trustPath));
    expect(status?.remediation).toContain("malformed");
  });

  it("reports invalid project settings in doctor when settings.json is malformed", async () => {
    const { home, write } = await piClient();
    const alignedCommand = command;
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await write(piConfiguration(piLauncherEntry(alignedCommand)));

    const projectDir = await createTestTempDirectory(
      "rea-pi-malformed-settings-",
    );
    await writePiProjectServers(projectDir, {
      rea: { enabled: false },
    });

    const settingsPath = join(home, ".pi", "agent", "settings.json");
    await writeFile(settingsPath, "{ malformed_json");

    vi.spyOn(process, "cwd").mockReturnValue(projectDir);

    const status = await piStatus(home);
    expect(status).toMatchObject(
      expectedPiProjectStatus("invalid", settingsPath),
    );
    expect(status?.remediation).toContain("malformed");
  });
});

it.runIf(process.platform !== "win32")(
  "keeps both user scopes when the Pi profile aliases project configuration",
  async () => {
    const home = await createTestTempDirectory("rea-pi-alias-home-");
    const projectDirectory = await createTestTempDirectory(
      "rea-pi-alias-project-",
    );
    const emptyDirectory = await createTestTempDirectory("rea-pi-alias-empty-");
    await writePiProjectServers(projectDirectory, {
      rea: piLauncherEntry(command),
    });
    const alias = join(home, "linked-agent");
    await symlink(join(projectDirectory, ".pi"), alias, "dir");
    const client = piPath(home, process.platform, {
      PI_CODING_AGENT_DIR: alias,
    });
    if (client === undefined) throw new Error("missing Pi client");
    const contents = await readFile(client.configPath);
    const inspect = (directory?: string) =>
      readEffectiveClientRegistrationConfiguration(
        client,
        undefined,
        process.platform,
        directory === undefined ? undefined : { projectDirectory: directory },
      );
    expect(await inspect(projectDirectory)).toMatchObject({
      ok: true,
      value: {
        scope: "user",
        launcherScope: "user",
        projectInspection: "evaluated",
      },
    });
    expect(await inspect(emptyDirectory)).toEqual(await inspect());
    expect((await readFile(client.configPath)).equals(contents)).toBe(true);
  },
);

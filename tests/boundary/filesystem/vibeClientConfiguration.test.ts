import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseClientToml } from "../../../src/application/ClientConfigurationToml.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { CURRENT_ENTRYPOINT_PATH } from "../../../src/process/CurrentEntrypointPath.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const vibeClientFor = (
  home: string,
  env: Readonly<NodeJS.ProcessEnv> = {},
  platform: NodeJS.Platform = process.platform,
) => {
  const [client] = supportedClients(home, platform, env, {}, "vibe");
  if (client === undefined) throw new Error("vibe client row is missing");
  return client;
};

const currentLauncher = (): readonly [string, string, ...string[]] => {
  const [command, entrypoint, ...rest] = currentClientRegistrationCommand();
  if (command === undefined || entrypoint === undefined)
    throw new Error("current REA launcher command is unavailable");
  return [command, entrypoint, ...rest];
};

const vibeProfile = (home: string, env: Readonly<NodeJS.ProcessEnv>) => {
  const client = vibeClientFor(home, env);
  const launcher = currentLauncher();
  return {
    launcher,
    inspect: (environment = env) =>
      inspectClientConfiguration(
        client,
        {},
        launcher,
        undefined,
        process.platform,
        environment,
      ),
    configure: () =>
      configureClientConfiguration(
        client,
        {},
        launcher,
        undefined,
        process.platform,
        env,
      ),
  };
};

const uninstallFromHome = (
  home: string,
  environment: Readonly<NodeJS.ProcessEnv>,
) =>
  runUninstall(
    false,
    systemUninstallHost(home, undefined, environment, process.platform),
  );

const readVibeStatus = async (
  home: string,
  environment: Readonly<NodeJS.ProcessEnv>,
) =>
  (
    await readClientRegistrationStatuses(home, CURRENT_ENTRYPOINT_PATH, {
      platform: process.platform,
      environment,
      selectedClientIds: ["vibe"],
      scope: "user",
    })
  ).find(({ client: id }) => id === "vibe");

describe("Mistral Vibe CLI configuration boundary", () => {
  it("resolves ~/.vibe/config.toml by default, honors VIBE_HOME, and refuses relative overrides", () => {
    const home = "/Users/analyst";
    const defaultClient = vibeClientFor(home, {}, "darwin");
    expect(defaultClient.configPath).toBe(`${home}/.vibe/config.toml`);
    expect(defaultClient.markerPath).toBe(`${home}/.vibe`);

    const customHome = `${home}/custom-vibe`;
    const customClient = vibeClientFor(
      home,
      { VIBE_HOME: customHome },
      "darwin",
    );
    expect(customClient.configPath).toBe(`${customHome}/config.toml`);
    expect(customClient.markerPath).toBe(customHome);

    const tildeClient = vibeClientFor(
      home,
      { VIBE_HOME: "~/profiles/vibe" },
      "darwin",
    );
    expect(tildeClient.configPath).toBe(`${home}/profiles/vibe/config.toml`);

    for (const VIBE_HOME of [" /profiles/vibe", "~\\profiles\\vibe"]) {
      expect(
        vibeClientFor(home, { VIBE_HOME }, "linux").configPathError,
      ).toContain("relative");
    }
    expect(
      vibeClientFor(
        "C:\\Users\\analyst",
        { VIBE_HOME: "~\\profiles\\vibe" },
        "win32",
      ).configPath,
    ).toBe("C:\\Users\\analyst\\profiles\\vibe\\config.toml");

    const relativeClient = vibeClientFor(
      home,
      { VIBE_HOME: "relative/vibe" },
      "darwin",
    );
    expect(relativeClient.configPathError).toContain("VIBE_HOME");
    expect(relativeClient.configPathError).toContain("relative");

    const drivelessWindows = vibeClientFor(
      "C:\\Users\\analyst",
      { VIBE_HOME: "\\vibe" },
      "win32",
    );
    expect(drivelessWindows.configPathError).toContain("VIBE_HOME");
    expect(drivelessWindows.configPathError).toContain("drive");
  });

  it
    .skipIf(process.platform === "win32")
    .each([
      "tilde",
      "trailing space",
      "missing directory",
      "regular file",
      "missing after a symlink",
      "dangling relative symlink",
      "dangling absolute symlink",
    ] as const)(
    "uses the VIBE_HOME profile selected by a %s path throughout registration",
    async (kind) => {
      const home = await createTestTempDirectory("rea-vibe-selected-");
      const target =
        kind === "trailing space"
          ? join(home, "vibe ")
          : join(home, "profiles", "vibe");
      const other = join(home, "vibe");
      await mkdir(target, { recursive: true });
      await mkdir(other);
      if (kind === "regular file")
        await writeFile(join(home, "file"), "preserve");
      if (kind === "tilde" || kind === "missing after a symlink") {
        const child = join(home, "profiles", "child");
        await mkdir(child);
        await symlink(child, join(home, "via"), "dir");
      }
      if (
        kind === "dangling relative symlink" ||
        kind === "dangling absolute symlink"
      ) {
        const missing = join("profiles", "absent");
        await symlink(
          kind === "dangling relative symlink" ? missing : join(home, missing),
          join(home, "via"),
          "dir",
        );
      }
      const overrides = {
        tilde: "~/via/../vibe",
        "trailing space": target,
        "missing directory": "~/missing/../profiles/vibe",
        "regular file": "~/file/missing/../../profiles/vibe",
        "missing after a symlink": "~/via/missing/../../vibe",
        "dangling relative symlink": "~/via/../vibe",
        "dangling absolute symlink": "~/via/../vibe",
      };
      const env = { VIBE_HOME: overrides[kind] };
      const selected = join(target, "config.toml");
      const unrelated = join(other, "config.toml");
      const original = '# selected\nactive_model = "devstral-2"\n';
      const untouched = "# unrelated profile\n";
      await writeFile(selected, original);
      await writeFile(unrelated, untouched);

      const { configure } = vibeProfile(home, env);
      expect(await configure()).toMatchObject({ status: "configured" });
      expect(await readFile(unrelated, "utf8")).toBe(untouched);
      expect(
        parseClientToml(await readFile(selected, "utf8")).mcp_servers,
      ).toEqual([expect.objectContaining({ name: "rea", transport: "stdio" })]);
      expect(await readFile(`${selected}.rea.backup`, "utf8")).toBe(original);
      expect(await readVibeStatus(home, env)).toMatchObject({
        state: "aligned",
      });
      expect(await configure()).toEqual({ status: "unchanged" });
      expect(
        (await uninstallFromHome(home, env)).items.find(
          ({ name }) => name === "vibe",
        ),
      ).toMatchObject({ status: "removed" });
      expect(parseClientToml(await readFile(selected, "utf8"))).toEqual(
        parseClientToml(original),
      );
      expect(await readFile(unrelated, "utf8")).toBe(untouched);
      await expect(access(`${unrelated}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        access(join(home, "profiles", "absent")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (kind === "regular file")
        expect(await readFile(join(home, "file"), "utf8")).toBe("preserve");
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a loop while resolving a Vibe parent component",
    async () => {
      const home = await createTestTempDirectory("rea-vibe-loop-");
      await symlink("second", join(home, "first"), "dir");
      await symlink("first", join(home, "second"), "dir");
      const client = vibeClientFor(home, { VIBE_HOME: "~/first/../vibe" });
      expect(client.configPathError).toContain("Symlink loop");
    },
  );

  it("round-trips a disposable Vibe profile through setup, doctor, idempotent rerun, and uninstall", async () => {
    const home = await createTestTempDirectory("rea-vibe-roundtrip-");
    const vibeHome = join(home, "disposable-vibe");
    const configPath = join(vibeHome, "config.toml");
    const env = { VIBE_HOME: vibeHome };
    const original = [
      "# User Vibe profile",
      'active_model = "devstral-2"',
      "",
      "# Sibling stdio server",
      "[[mcp_servers]]",
      'name = "fetch_server"',
      'transport = "stdio"',
      'command = "uvx"',
      'args = ["mcp-server-fetch"]',
      "",
      "[mcp_servers.env]",
      'NO_COLOR = "1"',
      "",
      "[[mcp_servers]]",
      'name = "mistralai"',
      'transport = "streamable-http"',
      'url = "https://api.mistral.ai/mcp"',
      "",
    ].join("\n");
    await mkdir(vibeHome, { recursive: true });
    await writeFile(configPath, original, "utf8");

    const { launcher, inspect, configure } = vibeProfile(home, env);

    expect(await inspect()).toMatchObject({ status: "update" });

    const configured = await configure();
    expect(configured.status).toBe("configured");
    const afterFirst = await readFile(configPath, "utf8");
    expect(afterFirst).toContain("# User Vibe profile");
    expect(afterFirst).toContain("# Sibling stdio server");
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(original);

    const parsed = parseClientToml(afterFirst);
    expect(parsed.active_model).toBe("devstral-2");
    expect(parsed.mcp_servers).toEqual([
      {
        name: "fetch_server",
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-fetch"],
        env: { NO_COLOR: "1" },
      },
      {
        name: "mistralai",
        transport: "streamable-http",
        url: "https://api.mistral.ai/mcp",
      },
      {
        name: "rea",
        transport: "stdio",
        command: launcher[0],
        args: launcher.slice(1),
      },
    ]);

    const doctorStatus = await readVibeStatus(home, env);
    expect(doctorStatus).toMatchObject({
      client: "vibe",
      config_path: configPath,
      command: [...launcher],
      command_identity: "owned",
      state: "aligned",
      remediation: null,
    });

    expect(await inspect()).toEqual({ status: "already_current" });
    expect(await configure()).toEqual({ status: "unchanged" });
    expect(await readFile(configPath, "utf8")).toBe(afterFirst);

    const uninstall = await uninstallFromHome(home, env);
    expect(uninstall.status).toBe("complete");
    expect(uninstall.items.find(({ name }) => name === "vibe")).toMatchObject({
      status: "removed",
    });
    const afterUninstall = await readFile(configPath, "utf8");
    expect(afterUninstall).toContain("# User Vibe profile");
    expect(afterUninstall).toContain("# Sibling stdio server");
    expect(parseClientToml(afterUninstall)).toEqual(parseClientToml(original));
  });

  it("reports user-owned same-name rea collisions in setup, doctor, and uninstall", async () => {
    const home = await createTestTempDirectory("rea-vibe-collision-");
    const vibeHome = join(home, ".vibe");
    const configPath = join(vibeHome, "config.toml");
    await mkdir(vibeHome, { recursive: true });
    const launcher = currentLauncher();

    const foreignStdio = [
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      'command = "uvx"',
      'args = ["custom-rea-server"]',
      "",
    ].join("\n");
    await writeFile(configPath, foreignStdio, "utf8");
    const client = vibeClientFor(home);

    expect(
      await inspectClientConfiguration(client, {}, launcher),
    ).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("foreign ownership"),
    });
    expect(
      await configureClientConfiguration(client, {}, launcher),
    ).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    expect(await readFile(configPath, "utf8")).toBe(foreignStdio);
    await expect(access(`${configPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const doctorForeign = await readVibeStatus(home, {});
    expect(doctorForeign).toMatchObject({
      state: "stale",
      command_identity: "foreign",
      remediation: expect.stringContaining("foreign ownership"),
    });

    const uninstallForeign = await uninstallFromHome(home, {});
    expect(uninstallForeign.status).toBe("complete");
    expect(
      uninstallForeign.items.find(({ name }) => name === "vibe")?.status,
    ).toBe("retained");
    expect(await readFile(configPath, "utf8")).toBe(foreignStdio);

    const foreignRemote = [
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "streamable-http"',
      'url = "https://example.invalid/mcp"',
      "",
    ].join("\n");
    await writeFile(configPath, foreignRemote, "utf8");
    expect(
      await inspectClientConfiguration(client, {}, launcher),
    ).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("unknown ownership"),
    });
    expect(await readFile(configPath, "utf8")).toBe(foreignRemote);

    const shadowedForeign = [
      foreignStdio,
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, shadowedForeign, "utf8");
    const doctorShadowedForeign = await readVibeStatus(home, {});
    expect(doctorShadowedForeign).toMatchObject({
      state: "stale",
      command_identity: "foreign",
      remediation: expect.stringContaining("foreign ownership"),
    });
    expect(
      await inspectClientConfiguration(client, {}, launcher),
    ).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("foreign ownership"),
    });
    const uninstallShadowed = await uninstallFromHome(home, {});
    expect(uninstallShadowed.status).toBe("failed");
    expect(
      uninstallShadowed.items.find(({ name }) => name === "vibe"),
    ).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("not REA-owned"),
    });
    expect(await readFile(configPath, "utf8")).toBe(shadowedForeign);

    const shadowedUnknown = [
      foreignRemote,
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, shadowedUnknown, "utf8");
    const doctorShadowedUnknown = await readVibeStatus(home, {});
    expect(doctorShadowedUnknown).toMatchObject({
      state: "unknown",
      command_identity: "unknown",
      remediation: expect.stringContaining("unknown ownership"),
    });

    const duplicateOwned = [
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, duplicateOwned, "utf8");
    const doctorDuplicateOwned = await readVibeStatus(home, {});
    expect(doctorDuplicateOwned).toMatchObject({
      state: "stale",
      command_identity: "owned",
      remediation: expect.stringContaining('Multiple "rea" registrations'),
    });
    expect(
      await configureClientConfiguration(client, {}, launcher),
    ).toMatchObject({ status: "configured" });
    const doctorDeduplicated = await readVibeStatus(home, {});
    expect(doctorDeduplicated).toMatchObject({
      state: "aligned",
      command_identity: "owned",
      remediation: null,
    });
  });

  it("blocks setup and explains unavailability in doctor when enable_mcp = false", async () => {
    const home = await createTestTempDirectory("rea-vibe-policy-");
    const vibeHome = join(home, "policy-vibe");
    const configPath = join(vibeHome, "config.toml");
    const env = { VIBE_HOME: vibeHome };
    await mkdir(vibeHome, { recursive: true });
    const { launcher, inspect, configure } = vibeProfile(home, env);

    const disabledWithoutRea = [
      "enable_mcp = false",
      'active_model = "devstral-2"',
      "",
    ].join("\n");
    await writeFile(configPath, disabledWithoutRea, "utf8");

    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("enable_mcp = false"),
    });
    expect(await configure()).toMatchObject({
      status: "failed",
      reason: "readback",
    });
    expect(await readFile(configPath, "utf8")).toBe(disabledWithoutRea);

    const doctorWithoutRea = await readVibeStatus(home, env);
    expect(doctorWithoutRea).toMatchObject({
      state: "manual",
      config_path: configPath,
      remediation: expect.stringContaining("enable_mcp = false"),
    });

    const disabledWithRea = [
      "enable_mcp = false",
      "",
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, disabledWithRea, "utf8");

    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("enable_mcp = false"),
    });

    const doctorWithRea = await readVibeStatus(home, env);
    expect(doctorWithRea).toMatchObject({
      state: "stale",
      command_identity: "owned",
      remediation: expect.stringContaining("enable_mcp = false"),
    });

    const uninstall = await uninstallFromHome(home, env);
    expect(uninstall.status).toBe("complete");
    expect(uninstall.items.find(({ name }) => name === "vibe")).toMatchObject({
      status: "removed",
    });
    expect(parseClientToml(await readFile(configPath, "utf8"))).toEqual({
      enable_mcp: false,
    });

    await writeFile(configPath, 'active_model = "devstral-2"\n', "utf8");
    const envDisabled = { VIBE_HOME: vibeHome, VIBE_ENABLE_MCP: "false" };
    expect(await inspect(envDisabled)).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("VIBE_ENABLE_MCP"),
    });
    expect(await readVibeStatus(home, envDisabled)).toMatchObject({
      state: "manual",
      remediation: expect.stringContaining("VIBE_ENABLE_MCP"),
    });

    const disabledWithOwned = [
      "enable_mcp = false",
      "",
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, disabledWithOwned, "utf8");
    const uninstallDisabled = await uninstallFromHome(home, env);
    expect(uninstallDisabled.status).toBe("complete");
    expect(
      uninstallDisabled.items.find(({ name }) => name === "vibe"),
    ).toMatchObject({ status: "removed" });
    expect(parseClientToml(await readFile(configPath, "utf8"))).toEqual({
      enable_mcp: false,
    });

    const nonBooleanWithOwned = [
      'enable_mcp = "false"',
      "",
      "[[mcp_servers]]",
      'name = "rea"',
      'transport = "stdio"',
      `command = ${JSON.stringify(launcher[0])}`,
      `args = ${JSON.stringify(launcher.slice(1))}`,
      "",
    ].join("\n");
    await writeFile(configPath, nonBooleanWithOwned, "utf8");
    expect(await inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("enable_mcp"),
    });
    expect(await readVibeStatus(home, env)).toMatchObject({
      state: "invalid",
      remediation: expect.stringContaining("boolean"),
    });
    const uninstallNonBoolean = await uninstallFromHome(home, env);
    expect(uninstallNonBoolean.status).toBe("failed");
    expect(await readFile(configPath, "utf8")).toBe(nonBooleanWithOwned);
  });

  it("refuses malformed config.toml in setup, doctor, and uninstall without rewriting it", async () => {
    const home = await createTestTempDirectory("rea-vibe-malformed-");
    const vibeHome = join(home, ".vibe");
    const configPath = join(vibeHome, "config.toml");
    await mkdir(vibeHome, { recursive: true });
    const malformed = '[[mcp_servers]\nname = "rea"\n';
    await writeFile(configPath, malformed, "utf8");

    const client = vibeClientFor(home);
    const launcher = currentLauncher();

    expect(
      await inspectClientConfiguration(client, {}, launcher),
    ).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("malformed"),
    });
    expect(
      await configureClientConfiguration(client, {}, launcher),
    ).toMatchObject({ status: "failed", reason: "readback" });
    expect(await readFile(configPath, "utf8")).toBe(malformed);

    const doctor = await readVibeStatus(home, {});
    expect(doctor).toMatchObject({
      state: "invalid",
      config_path: configPath,
    });

    const uninstall = await uninstallFromHome(home, {});
    expect(uninstall.status).toBe("failed");
    expect(await readFile(configPath, "utf8")).toBe(malformed);
  });
});

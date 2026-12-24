import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import {
  clientSkillDirectories,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { detectClients } from "../../../src/application/SetupHost.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const command = currentClientRegistrationCommand();
const registration = {
  type: "stdio",
  command: command[0],
  args: command.slice(1),
  active: true,
  toolCallTimeoutSeconds: expect.any(Number) as number,
};

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const flint = (
  home: string,
  env: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
) => {
  const client = supportedClients(home, platform, env).find(
    ({ name }) => name === "flint",
  );
  if (client === undefined) throw new Error("missing Flint client");
  return client;
};

const APPLICATION_DATA: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  win32: ["AppData", "Roaming"],
  darwin: ["Library", "Application Support"],
};

const hostHome = async () => {
  const home = await createTestTempDirectory("rea-flint-");
  const root = join(
    home,
    ...(APPLICATION_DATA[HOST_PLATFORM.platform] ?? [".local", "share"]),
  );
  const jan = join(root, "Jan");
  const own = join(root, "Flint");
  await mkdir(join(jan, "data"), { recursive: true });
  await mkdir(join(own, "data"), { recursive: true });
  const save = (folder: string) =>
    writeFile(
      join(jan, "settings.json"),
      JSON.stringify({ data_folder: folder }),
    );
  return { home, jan, own, save };
};

describe("Flint data folder resolution", () => {
  it.each([
    [
      "win32",
      "C:\\Users\\a",
      { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
      "C:\\Users\\a\\AppData\\Roaming\\Flint\\data\\mcp_config.json",
    ],
    [
      "darwin",
      "/Users/a",
      {},
      "/Users/a/Library/Application Support/Flint/data/mcp_config.json",
    ],
    ["linux", "/home/a", {}, "/home/a/.local/share/Flint/data/mcp_config.json"],
    [
      "linux",
      "/home/a",
      { XDG_DATA_HOME: "/xdg" },
      "/xdg/Flint/data/mcp_config.json",
    ],
    [
      "linux",
      "/home/a",
      { FLINT_DATA_FOLDER: "/flint", JAN_DATA_FOLDER: "/jan" },
      "/flint/mcp_config.json",
    ],
    ["linux", "/home/a", { JAN_DATA_FOLDER: "/jan" }, "/jan/mcp_config.json"],
  ] as const)("uses the %s folder for %s", (platform, home, env, path) => {
    expect(flint(home, env, platform).configPath).toBe(path);
  });

  it("follows a saved custom folder and falls back when it is gone", async () => {
    const { home, own, save } = await hostHome();
    const custom = await createTestTempDirectory("rea-flint-custom-");
    await save(custom);
    expect(flint(home).configPath).toBe(join(custom, "mcp_config.json"));
    await save(join(custom, "gone"));
    expect(flint(home).configPath).toBe(join(own, "data", "mcp_config.json"));
  });

  it("uses Jan's folder only when Flint does", async () => {
    const { home, jan, own, save } = await hostHome();
    const janConfig = join(jan, "data", "mcp_config.json");
    const ownConfig = join(own, "data", "mcp_config.json");
    const decide = (decision: string) =>
      writeFile(
        join(own, "legacy_data_decision.json"),
        JSON.stringify({ decision }),
      );
    await save(join(jan, "data"));
    expect(flint(home).configPath).toBe(ownConfig);
    await writeFile(join(jan, "data", "flint-profile.json"), "{}");
    expect(flint(home).configPath).toBe(janConfig);
    await decide("fresh");
    expect(flint(home).configPath).toBe(ownConfig);
    await decide("use");
    expect(flint(home).configPath).toBe(janConfig);
    await writeFile(
      join(own, "migration_manifest.json"),
      JSON.stringify({
        mode: "copy",
        status: "complete",
        destination: { data_folder: join(own, "data") },
      }),
    );
    expect(flint(home).configPath).toBe(ownConfig);
  });

  it("reports unreadable settings and relative overrides", async () => {
    const { home, jan } = await hostHome();
    await writeFile(join(jan, "settings.json"), "{");
    expect(flint(home).configPathError).toContain("settings.json");
    expect(
      flint(home, { FLINT_DATA_FOLDER: "data" }).configPathError,
    ).toContain("FLINT_DATA_FOLDER");
  });

  it("reports a saved folder it cannot inspect instead of guessing", async () => {
    const { home, save } = await hostHome();
    await save("unreadable\0folder");
    expect(flint(home).configPathError).toContain("could not be read");
  });

  it.each(["default", "custom", "override"] as const)(
    "detects the %s folder only after Flint has run there",
    async (layout) => {
      const { home, jan, own, save } = await hostHome();
      const folder =
        layout === "default"
          ? join(jan, "data")
          : await createTestTempDirectory("rea-flint-jan-");
      await save(layout === "override" ? join(jan, "data") : folder);
      await writeFile(join(folder, "mcp_config.json"), "{}");
      const env = layout === "override" ? { JAN_DATA_FOLDER: folder } : {};
      const names = async () =>
        (await detectClients(home, HOST_PLATFORM.platform, env)).map(
          ({ name }) => name,
        );
      expect(await names()).not.toContain("flint");
      const used = layout === "default" ? join(own, "data") : folder;
      await writeFile(join(used, "flint-profile.json"), "{}");
      expect(await names()).toContain("flint");
    },
  );
});

describe("Flint registration", () => {
  it("registers an active server and keeps other servers and settings", async () => {
    const home = await createTestTempDirectory("rea-flint-setup-");
    const data = await createTestTempDirectory("rea-flint-data-");
    const env = { FLINT_DATA_FOLDER: data };
    await writeFile(join(data, "flint-profile.json"), "{}");
    const client = flint(home, env, HOST_PLATFORM.platform);
    const other = { command: "npx", args: ["other"], env: {}, active: false };
    const mcpSettings = { toolCallTimeoutSeconds: 120 };
    await writeFile(
      client.configPath,
      JSON.stringify({ mcpServers: { other }, mcpSettings }),
    );
    const state = async () =>
      (
        await readClientRegistrationStatuses(home, undefined, {
          platform: HOST_PLATFORM.platform,
          environment: env,
        })
      ).find(({ client: name }) => name === "flint")?.state;
    const read = async () =>
      JSON.parse(await readFile(client.configPath, "utf8")) as unknown;
    const expected = {
      mcpServers: { other, rea: registration },
      mcpSettings,
    };

    expect(
      (await configureClientConfiguration(client, {}, command)).status,
    ).toBe("configured");
    expect(await read()).toEqual(expected);
    expect(
      (await read()) as {
        mcpServers: { rea: { toolCallTimeoutSeconds: number } };
      },
    ).toSatisfy(
      (value: { mcpServers: { rea: { toolCallTimeoutSeconds: number } } }) =>
        value.mcpServers.rea.toolCallTimeoutSeconds > 30,
    );
    expect(await state()).toBe("aligned");
    expect(
      (await configureClientConfiguration(client, {}, command)).status,
    ).toBe("unchanged");

    for (const active of [false, undefined]) {
      await writeFile(
        client.configPath,
        JSON.stringify({
          mcpServers: {
            other,
            rea: { ...registration, toolCallTimeoutSeconds: 30, active },
          },
          mcpSettings,
        }),
      );
      expect(await state()).toBe("stale");
      await configureClientConfiguration(client, {}, command);
      expect(await read()).toEqual(expected);
    }
  });

  it("installs the skill in Flint's global skills folder", () => {
    expect(
      clientSkillDirectories(
        "/home/a",
        ["flint"],
        { FLINT_DATA_FOLDER: "/flint" },
        "linux",
      ),
    ).toEqual({
      directories: [
        { client: "flint", directory: "/flint/agent-workspace/skills" },
      ],
      unresolved: [],
    });
  });
});

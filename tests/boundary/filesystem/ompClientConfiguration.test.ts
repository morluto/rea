import { inspectClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseJsonc } from "jsonc-parser";

import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

const command = currentClientRegistrationCommand();

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const ompPath = (env: Parameters<typeof supportedClients>[2]) =>
  supportedClients("/home/a", "linux", env).find(({ name }) => name === "omp");

describe("OMP configuration paths", () => {
  it("uses the default agent directory and OMP's environment overrides", () => {
    expect(ompPath({})).toMatchObject({
      name: "omp",
      displayName: "OMP",
      configPath: "/home/a/.omp/agent/mcp.json",
      markerPath: "/home/a/.omp/agent",
      format: "omp",
    });
    expect(ompPath({ PI_CONFIG_DIR: ".pi" })?.configPath).toBe(
      "/home/a/.pi/agent/mcp.json",
    );
    expect(ompPath({ PI_CODING_AGENT_DIR: "/custom/agent" })?.configPath).toBe(
      "/custom/agent/mcp.json",
    );
    expect(ompPath({ PI_CODING_AGENT_DIR: "agent" })?.configPath).toBe(
      resolve("agent", "mcp.json"),
    );
  });

  it("follows the active named profile like OMP", () => {
    expect(
      ompPath({ OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "/custom/agent" })
        ?.configPath,
    ).toBe("/home/a/.omp/profiles/work/agent/mcp.json");
    expect(ompPath({ PI_PROFILE: "legacy" })?.configPath).toBe(
      "/home/a/.omp/profiles/legacy/agent/mcp.json",
    );
    expect(ompPath({ OMP_PROFILE: "", PI_PROFILE: "legacy" })?.configPath).toBe(
      "/home/a/.omp/agent/mcp.json",
    );
    for (const profile of ["default", " "])
      expect(ompPath({ OMP_PROFILE: profile })?.configPath).toBe(
        "/home/a/.omp/agent/mcp.json",
      );
  });
});

it.each([
  ["OMP_PROFILE", "Bad Name"],
  ["OMP_PROFILE", "../escape"],
  ["OMP_PROFILE", "trailing."],
  ["OMP_PROFILE", "con.txt"],
  ["OMP_PROFILE", "com0"],
  ["OMP_PROFILE", "lpt0"],
  ["OMP_PROFILE", "a".repeat(65)],
  ["PI_PROFILE", "Bad Name"],
])("refuses the OMP profile %s=%s", async (name, profile) => {
  const client = ompPath({ [name]: profile });
  if (client === undefined) throw new Error("missing OMP client");
  expect(client.configPathError).toContain(
    `Invalid OMP profile ${JSON.stringify(profile)}`,
  );
  expect(await inspectClientConfiguration(client, {}, command)).toEqual({
    status: "invalid",
    remediation: client.configPathError,
  });
});

it("ignores an invalid legacy profile when OMP selects its default", () => {
  const client = ompPath({ OMP_PROFILE: " ", PI_PROFILE: "Bad Name" });
  expect(client?.configPathError).toBeUndefined();
  expect(client?.configPath).toBe("/home/a/.omp/agent/mcp.json");
});

describe("OMP disabledServers denylist", () => {
  const ompClient = async () => {
    const home = await createTestTempDirectory("rea-omp-");
    const client = supportedClients(home, process.platform, {}).find(
      ({ name }) => name === "omp",
    );
    if (client?.markerPath === undefined) throw new Error("missing OMP client");
    await mkdir(client.markerPath, { recursive: true });
    return clientConfigurationFile(home, client, command);
  };

  it("removes rea from disabledServers while keeping other names and comments", async () => {
    const file = await ompClient();
    await file.write(`{
  // Keep this note.
  "mcpServers": { "other": { "command": "other-server" } },
  "disabledServers": ["other", "rea"]
}
`);
    expect((await file.setup()).status).toBe("configured");
    const text = await file.read();
    expect(text).toContain("// Keep this note.");
    expect(parseJsonc(text)).toEqual({
      mcpServers: {
        other: { command: "other-server" },
        rea: { type: "stdio", command: command[0], args: command.slice(1) },
      },
      disabledServers: ["other"],
    });
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect((await file.uninstall()).status).toBe("removed");
    expect(parseJsonc(await file.read())).toEqual({
      mcpServers: { other: { command: "other-server" } },
      disabledServers: ["other"],
    });
  });

  it("reports a registration hidden by disabledServers as stale", async () => {
    const file = await ompClient();
    const entry = command[1];
    const registration = {
      command: process.execPath,
      args: [entry, "mcp"],
    };

    const stateOf = async (document: object) => {
      await file.write(JSON.stringify(document));
      return (await file.status())?.state;
    };
    expect(
      await stateOf({
        mcpServers: { rea: registration },
        disabledServers: ["rea"],
      }),
    ).toBe("stale");
    const disabledEntry = { ...registration, enabled: false };
    expect(await stateOf({ mcpServers: { rea: disabledEntry } })).toBe("stale");
    expect(
      await stateOf({
        mcpServers: { rea: disabledEntry },
        enabledServers: ["rea"],
      }),
    ).toBe("aligned");
    expect(
      await stateOf({
        mcpServers: { rea: disabledEntry },
        enabledServers: ["rea"],
        disabledServers: ["rea"],
      }),
    ).toBe("stale");
    expect(await stateOf({ mcpServers: { rea: registration } })).toBe(
      "aligned",
    );
    expect(
      await stateOf({
        mcpServers: { rea: { ...registration, type: "http" } },
      }),
    ).toBe("invalid");
    expect(file.client.configPath).toBe(
      join(file.home, ".omp", "agent", "mcp.json"),
    );
  });
});

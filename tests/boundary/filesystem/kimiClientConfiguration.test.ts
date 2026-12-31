import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import {
  clientSkillDirectories,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import { MCP_STARTUP_POLICY } from "../../../src/config/mcpStartupPolicy.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

const command = currentClientRegistrationCommand();

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const kimiPath = (
  home: string,
  platform: NodeJS.Platform,
  env: Parameters<typeof supportedClients>[2] = {},
) => supportedClients(home, platform, env).find(({ name }) => name === "kimi");

const expectedRegistration = (
  launcher: readonly string[],
  profile?: "compact",
  toolTimeoutMs = 450_000,
) => ({
  command: launcher[0],
  args: launcher.slice(1),
  ...(profile === undefined
    ? {}
    : { env: { REA_MCP_INPUT_SCHEMA_PROFILE: profile } }),
  startupTimeoutMs: MCP_STARTUP_POLICY.clientStartupTimeoutMs,
  toolTimeoutMs,
});

describe("Kimi Code configuration paths and skills", () => {
  it.each([
    [undefined, join("/home/a/.kimi-code")],
    ["", join("/home/a/.kimi-code")],
    [join("/tmp", "isolated-kimi"), join("/tmp", "isolated-kimi")],
  ])("resolves KIMI_CODE_HOME for %j", (override, directory) => {
    const client = kimiPath(
      "/home/a",
      "linux",
      override === undefined ? {} : { KIMI_CODE_HOME: override },
    );
    expect(client).toMatchObject({
      name: "kimi",
      displayName: "Kimi Code",
      configPath: join(directory, "mcp.json"),
      markerPath: directory,
      format: "kimi",
    });
  });

  it("uses the existing shared skill destination without a separate skill root", () => {
    expect(
      clientSkillDirectories("/home/a", ["kimi"], {}, HOST_PLATFORM.platform)
        .directories,
    ).toEqual([{ client: "shared", directory: "/home/a/.agents/skills" }]);
  });
});

const kimiClient = async () => {
  const home = await createTestTempDirectory("rea-kimi-");
  const client = kimiPath(home, process.platform, {});
  if (client?.markerPath === undefined)
    throw new Error("missing Kimi Code client");
  await mkdir(client.markerPath, { recursive: true });
  const file = clientConfigurationFile(home, client, command);
  return {
    ...file,
    registration: async () => JSON.parse(await file.read()).mcpServers.rea,
    writeRegistration: (rea: object) =>
      file.write(JSON.stringify({ mcpServers: { rea } })),
  };
};

describe("Kimi Code registration lifecycle", () => {
  it("preserves the caller's enabledTools selection during refresh", async () => {
    const file = await kimiClient();
    const enabledTools = ["binary_session", "analyze_javascript_application"];
    await file.writeRegistration({
      command: "npx",
      args: ["-y", "rea-agents@6.6.0", "mcp"],
      enabledTools,
    });
    expect((await file.setup()).status).toBe("configured");
    expect(await file.registration()).toEqual({
      ...expectedRegistration(command),
      enabledTools,
    });
    expect((await file.setup()).status).toBe("unchanged");
  });

  it("keeps a longer selected timeout, raises a shorter one, and keeps backups idempotent", async () => {
    const file = await kimiClient();
    const original = JSON.stringify({
      mcpServers: {
        rea: {
          ...expectedRegistration(["npx", "-y", "rea-agents@6.6.0", "mcp"]),
          startupTimeoutMs: 90_000,
          toolTimeoutMs: 300_000,
        },
      },
    });
    await file.write(original);

    expect(await file.setup()).toMatchObject({
      status: "configured",
      backupPath: `${file.client.configPath}.rea.backup`,
    });
    expect(await file.registration()).toEqual({
      ...expectedRegistration(command),
      startupTimeoutMs: 90_000,
      toolTimeoutMs: 450_000,
    });
    expect(await file.readBackup()).toBe(original);
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.status()).toMatchObject({
      state: "aligned",
      remediation: null,
    });
  });

  it("derives a client deadline beyond Node's timer ceiling for an alternative provider selector", async () => {
    const file = await kimiClient();
    expect(
      await file.setup({
        REA_ANALYSIS_PROVIDER: "ida",
        REA_GHIDRA_STARTUP_TIMEOUT_MS: "2147483647",
      }),
    ).toMatchObject({ status: "configured" });
    expect((await file.registration()).toolTimeoutMs).toBe(2_147_603_647);
  });

  it("registers without type, preserves unrelated settings, backs up, and is idempotent", async () => {
    const file = await kimiClient();
    const original = `{
  "customSetting": { "enabled": true },
  "mcpServers": {
    "other": { "command": "other-server", "startupTimeoutMs": 5000 }
  }
}
`;
    await file.write(original);

    expect(await file.setup()).toEqual({
      status: "configured",
      backupPath: `${file.client.configPath}.rea.backup`,
    });
    const text = await file.read();
    expect(JSON.parse(text)).toEqual({
      customSetting: { enabled: true },
      mcpServers: {
        other: { command: "other-server", startupTimeoutMs: 5000 },
        rea: expectedRegistration(command),
      },
    });
    expect(text).not.toContain('"type"');
    expect(text).not.toContain('"transport"');
    expect(await file.readBackup()).toBe(original);
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.read()).toBe(text);
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });

    expect((await file.uninstall()).status).toBe("removed");
    expect(JSON.parse(await file.read())).toEqual({
      customSetting: { enabled: true },
      mcpServers: {
        other: { command: "other-server", startupTimeoutMs: 5000 },
      },
    });
  });
});

describe("Kimi Code input-schema profile selection", () => {
  it("refuses to preserve a stored removed full profile", async () => {
    const file = await kimiClient();
    const stored = JSON.stringify({
      mcpServers: {
        rea: {
          command: "npx",
          args: ["-y", "rea-agents@6.6.0", "mcp"],
          env: { REA_MCP_INPUT_SCHEMA_PROFILE: "full" },
        },
      },
    });
    await file.write(stored);

    expect((await file.setup()).status).toBe("failed");
    expect(await file.read()).toBe(stored);
  });

  it("uses the caller's explicit compact profile", async () => {
    const file = await kimiClient();
    expect(
      (await file.setup({ REA_MCP_INPUT_SCHEMA_PROFILE: "compact" })).status,
    ).toBe("configured");
    expect(await file.registration()).toEqual(
      expectedRegistration(command, "compact"),
    );
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
  });

  it.each([["compact", "full"]] as const)(
    "lets explicit setup %s replace stored %s",
    async (overrideProfile, storedProfile) => {
      const file = await kimiClient();
      await file.writeRegistration({
        command: "npx",
        args: ["-y", "rea-agents@6.6.0", "mcp"],
        env: { REA_MCP_INPUT_SCHEMA_PROFILE: storedProfile },
      });

      expect(
        (await file.setup({ REA_MCP_INPUT_SCHEMA_PROFILE: overrideProfile }))
          .status,
      ).toBe("configured");
      expect(await file.registration()).toEqual(
        expectedRegistration(command, overrideProfile),
      );
    },
  );

  it("reports an omitted-profile registration aligned because compact is the server default", async () => {
    const file = await kimiClient();
    await file.writeRegistration({
      command: command[0],
      args: command.slice(1),
      startupTimeoutMs: MCP_STARTUP_POLICY.clientStartupTimeoutMs,
      toolTimeoutMs: 450_000,
    });

    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.registration()).toEqual(expectedRegistration(command));
  });
});

describe("Kimi Code package launchers", () => {
  it.each([
    ["npx", "linux"],
    ["bunx", "linux"],
    ["npx", "win32"],
    ["bunx", "win32"],
  ] as const)(
    "migrates the legacy %s launcher on %s",
    async (runner, platform) => {
      const file = await kimiClient();
      const pinned = PRODUCT_IDENTITY.registrationPackageSpecifier;
      const previous =
        runner === "npx"
          ? ["npx", "-y", pinned, "mcp"]
          : ["bunx", pinned, "mcp"];
      const legacy =
        platform === "win32" ? ["cmd.exe", "/d", "/c", ...previous] : previous;
      expect(
        (await configureClientConfiguration(file.client, {}, legacy)).status,
      ).toBe("configured");
      expect(
        (
          await readClientRegistrationStatuses(file.home, undefined, {
            platform,
            environment: {},
          })
        ).find(({ client: name }) => name === "kimi"),
      ).toMatchObject({ state: "stale" });
      const launcher = currentClientRegistrationCommand({ platform });
      expect(
        (await configureClientConfiguration(file.client, {}, launcher)).status,
      ).toBe("configured");
      expect(await file.registration()).toEqual(expectedRegistration(launcher));
      expect(
        (
          await readClientRegistrationStatuses(file.home, undefined, {
            platform,
            environment: {},
          })
        ).find(({ client: name }) => name === "kimi"),
      ).toMatchObject({ state: "aligned", command: launcher });
      expect(
        await configureClientConfiguration(file.client, {}, launcher),
      ).toEqual({
        status: "unchanged",
      });
    },
  );
});

describe("Kimi Code transport validation", () => {
  it("creates a registration in a zero-byte file and accepts whitespace-only files", async () => {
    const file = await kimiClient();
    for (const original of ["", " \n\t"]) {
      await file.write(original);
      expect((await file.setup()).status).toBe("configured");
      expect(await file.registration()).toEqual(expectedRegistration(command));
      expect(await file.setup()).toEqual({
        status: "unchanged",
      });
      expect((await file.uninstall()).status).toBe("removed");
    }
  });

  it.each([
    '{"mcpServers": {',
    '{/* comment */ "mcpServers": {}}',
    '{"mcpServers": {},}',
    '\uFEFF{"mcpServers": {}}',
  ])("rejects invalid strict JSON %j without writes", async (original) => {
    const file = await kimiClient();
    await file.write(original);
    expect(await file.setup()).toEqual({
      status: "failed",
      reason: "readback",
    });
    expect(await file.read()).toBe(original);
    await file.expectNoBackup();
  });

  it("accepts explicit stdio transport without causing repeated rewrites", async () => {
    const file = await kimiClient();
    await file.writeRegistration({
      transport: "stdio",
      ...expectedRegistration(command),
    });
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect((await file.registration()).transport).toBe("stdio");
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
  });

  it.each(["sse"])(
    "rejects explicit transport %j instead of silently accepting another protocol",
    async (transport) => {
      const file = await kimiClient();
      await file.writeRegistration({
        transport,
        ...expectedRegistration(command),
      });
      expect(await file.status()).toMatchObject({
        state: "invalid",
        command: [],
      });
    },
  );
});

describe("Kimi Code timeout alignment", () => {
  it.each([
    ["startupTimeoutMs", 1, "stale"],
    ["toolTimeoutMs", 1, "stale"],
    ["startupTimeoutMs", 30_000, "aligned"],
    ["toolTimeoutMs", 450_000, "aligned"],
    ["startupTimeoutMs", undefined, "stale"],
    ["toolTimeoutMs", undefined, "stale"],
  ] as const)("reports %s timeout %j as %s", async (field, value, state) => {
    const file = await kimiClient();
    const registration = {
      ...expectedRegistration(command),
      [field]: value,
    };
    await file.writeRegistration(registration);
    expect(await file.status()).toMatchObject({ state });
  });

  it("uses a direct installed REA command without requiring a package runner", async () => {
    const file = await kimiClient();
    const entry = join(file.home, "scripts", "rea.mjs");
    const launcher = [process.execPath, entry, "mcp"];
    expect(
      (await configureClientConfiguration(file.client, {}, launcher)).status,
    ).toBe("configured");
    expect(
      (
        await readClientRegistrationStatuses(file.home, entry, {
          platform: HOST_PLATFORM.platform,
          environment: {},
        })
      ).find(({ client: name }) => name === "kimi"),
    ).toMatchObject({ state: "aligned", command: launcher });
  });

  it("leaves a foreign rea-key registration out of aligned state", async () => {
    const file = await kimiClient();
    await file.writeRegistration({
      ...expectedRegistration(command),
      command: "another-package",
      args: ["mcp"],
    });
    expect(await file.status()).toMatchObject({ state: "stale" });
  });
});

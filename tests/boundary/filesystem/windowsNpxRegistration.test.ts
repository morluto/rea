import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  classifyClientRegistrationCommand,
  currentClientRegistrationCommand,
} from "../../../src/application/ClientRegistrationIdentity.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { npmCmdShim } from "../../fixtures/npmCmdShim.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";
import { processTest } from "../../support/process/processFixture.js";

// These writer tests model setup running from REA's actual entrypoint, not Vitest's worker.
vi.mock(
  "../../../src/process/CurrentEntrypointPath.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/process/CurrentEntrypointPath.js")
      >();
    const { fileURLToPath } = await import("node:url");
    return {
      ...actual,
      CURRENT_ENTRYPOINT_PATH: fileURLToPath(
        new URL("../../../scripts/rea.mjs", import.meta.url),
      ),
    };
  },
);

const configurationSchema = z.object({
  mcpServers: z.object({
    rea: z.object({ command: z.string(), args: z.array(z.string()) }),
  }),
});

it.skipIf(process.platform !== "win32").each(["global", "local"] as const)(
  "identifies the Windows %s npm shim selected by a bare rea command",
  async (layout) => {
    const root = await createTestTempDirectory("rea-windows-bare-shim-");
    const script = join(
      root,
      "node_modules",
      PRODUCT_IDENTITY.packageName,
      "scripts",
      "rea.mjs",
    );
    const bin = layout === "local" ? join(root, "node_modules", ".bin") : root;
    const targetDirectory = layout === "local" ? ".." : "node_modules";
    const target = `${targetDirectory}\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`;
    await mkdir(dirname(script), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(script, "#!/usr/bin/env node\n");

    const shim = join(bin, `${PRODUCT_IDENTITY.cliBinary}.cmd`);
    const command = [PRODUCT_IDENTITY.cliBinary, "mcp"];
    const lookup = {
      environment: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    };
    await writeFile(shim, npmCmdShim(target));
    expect(classifyClientRegistrationCommand(command, script, lookup)).toBe(
      "owned",
    );

    await writeFile(shim, npmCmdShim(`%TARGET%\\${target}`));
    expect(classifyClientRegistrationCommand(command, script, lookup)).toBe(
      "unknown",
    );
  },
);

it.each([
  {
    previousCommand: [
      "npx",
      "-y",
      PRODUCT_IDENTITY.registrationPackageSpecifier,
      "mcp",
    ],
  },
  { previousCommand: ["cmd", "/c", "npx", "-y", "rea-agents@5.0.0", "mcp"] },
])(
  "migrates Windows npx registration $previousCommand idempotently and uninstalls only REA",
  async ({ previousCommand }) => {
    const home = await createTestTempDirectory("rea-windows-registration-");
    const configPath = join(home, ".claude.json");
    const original = JSON.stringify({
      theme: "dark",
      mcpServers: {
        other: { command: "another-server" },
        rea: {
          command: previousCommand[0],
          args: previousCommand.slice(1),
        },
      },
    });
    await writeFile(configPath, original);
    expect(
      await readClientRegistrationStatuses(home, undefined, {
        platform: "win32",
        environment: {},
      }),
    ).toContainEqual(
      expect.objectContaining({ client: "claude_code", state: "stale" }),
    );
    const client = {
      name: "claude_code",
      registrationProfile: supportedClientRegistrationProfile("claude_code"),
      configPath,
      format: "claude_code",
    } as const;
    const command = currentClientRegistrationCommand({ platform: "win32" });
    expect(
      await configureClientConfiguration(client, {}, command),
    ).toMatchObject({ status: "configured" });
    expect(
      await readClientRegistrationStatuses(home, undefined, {
        platform: "win32",
        environment: {},
      }),
    ).toContainEqual(
      expect.objectContaining({ client: "claude_code", state: "aligned" }),
    );
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(original);
    expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
      status: "removed",
    });
    const remaining: unknown = JSON.parse(await readFile(configPath, "utf8"));
    expect(remaining).toEqual({
      theme: "dark",
      mcpServers: { other: { command: "another-server" } },
    });
  },
);

it("keeps the Windows direct launcher aligned through Codex TOML setup and removal", async () => {
  const home = await createTestTempDirectory("rea-windows-codex-");
  await mkdir(join(home, ".codex"));
  const configPath = join(home, ".codex", "config.toml");
  const original =
    '\uFEFF# Keep this explanation.\nnotify = ["a", "b"]\nliteral = \'C:\\demo\\path\'\ndisabled_mcp_servers = ["rea"]\n\n[mcp_servers.other]\ncommand = "another-server"\n';
  await writeFile(configPath, original);
  const client = {
    name: "codex",
    registrationProfile: supportedClientRegistrationProfile("codex"),
    configPath,
    format: "toml",
  } as const;
  const command = currentClientRegistrationCommand({ platform: "win32" });
  expect(await configureClientConfiguration(client, {}, command)).toMatchObject(
    { status: "configured" },
  );
  expect(
    await readClientRegistrationStatuses(home, undefined, {
      platform: "win32",
      environment: {},
    }),
  ).toContainEqual(
    expect.objectContaining({ client: "codex", state: "aligned" }),
  );
  expect(await configureClientConfiguration(client, {}, command)).toEqual({
    status: "unchanged",
  });
  expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(original);
  expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
    status: "removed",
  });
  expect(await readFile(configPath, "utf8")).toBe(original);
});

it("retains rea-named custom shell registrations without writing a backup", async () => {
  const home = await createTestTempDirectory("rea-custom-shell-registration-");
  const configPath = join(home, ".claude.json");
  const client = {
    name: "claude_code",
    registrationProfile: supportedClientRegistrationProfile("claude_code"),
    configPath,
    format: "claude_code",
  } as const;
  for (const command of [
    ["cmd.exe", "/d", "/c", "node", "custom.js", "mcp"],
    ["cmd.exe", "/k", "npx", "-y", "rea-agents@5.0.0", "mcp"],
    ["cmd.exe", "/c", "npx -y rea-agents@5.0.0 mcp"],
    ["cmd.exe", "/c", "npx", "-y", "another-package", "mcp"],
    ["cmd.exe", "/c", "npx", "-y", "rea-agents@5.0.0", "mcp", "&", "other"],
    ["cmd.exe", "/c", "npx", "-y", "rea-agents@5.0.0 & other", "mcp"],
    ["cmd.exe", "/c", "bunx", "another-package", "mcp"],
    ["cmd.exe", "/c", "bunx", "-y", "rea-agents@5.0.0", "mcp"],
    ["cmd.exe", "/c", "bunx", "rea-agents@5.0.0", "mcp", "&", "other"],
  ]) {
    const original = JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    });
    await writeFile(configPath, original);
    expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
      status: "retained",
    });
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(readFile(`${configPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});

it.skipIf(process.platform !== "win32")(
  "starts the written Windows registration without current-directory package runners",
  async () => {
    const root = await createTestTempDirectory("rea-windows-mcp-");
    const home = join(root, "home with spaces");
    await mkdir(home);
    const configPath = join(home, ".claude.json");
    const setupClient = {
      name: "claude_code",
      registrationProfile: supportedClientRegistrationProfile("claude_code"),
      configPath,
      format: "claude_code",
    } as const;
    const command = currentClientRegistrationCommand({ platform: "win32" });
    expect(await configureClientConfiguration(setupClient)).toMatchObject({
      status: "configured",
    });
    const registration = configurationSchema.parse(
      JSON.parse(await readFile(configPath, "utf8")),
    ).mcpServers.rea;
    expect([registration.command, ...registration.args]).toEqual(command);
    expect(isAbsolute(registration.command)).toBe(true);
    const marker = join(home, "runner-called.txt");
    for (const runner of ["npx", "bunx"])
      await writeFile(
        join(home, `${runner}.cmd`),
        `@echo unexpected>"${marker}"\r\n@exit /b 73\r\n`,
      );
    await writeFile(join(home, ".npmrc"), "registry=http://127.0.0.1:9/\n");
    const transport = new StdioClientTransport({
      command: registration.command,
      args: registration.args,
      cwd: home,
      env: getDefaultEnvironment(),
      stderr: "pipe",
    });
    const client = new Client(
      {
        name: "windows-direct-registration",
        version: "1",
      },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.version).toBe(
        PRODUCT_IDENTITY.packageVersion,
      );
      const status = await client.callTool({
        name: "binary_session",
        arguments: {},
      });
      expect(status.isError).not.toBe(true);
      expect(status.structuredContent).toMatchObject({
        result: { open: false },
      });
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await client.close();
      await transport.close();
    }
  },
);

processTest.skipIf(process.platform !== "win32")(
  "mcp add blocks an implicit MSIX-private launcher before writing client files",
  async ({ processes }) => {
    const home = await createTestTempDirectory("rea-msix-mcp-add-");
    const environment = await registrationEnvironment(home, {
      CLAUDE_CONFIG_DIR: home,
    });
    const isolatedConfig = join(home, ".claude.json");
    const installed = join(home, "installed", "rea.mjs");
    const privateEntry = join(
      home,
      "localappdata",
      "Packages",
      "Fixture_123",
      "LocalCache",
      "rea.mjs",
    );
    const original = '{"mcpServers":{"other":{"command":"unchanged"}}}\n';
    const launcher = `import ${JSON.stringify(pathToFileURL(resolve("scripts/rea.mjs")).href)};\n`;
    for (const entry of [installed, privateEntry]) {
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(entry, launcher);
    }
    await writeFile(isolatedConfig, original);
    const run = (entry: string, args: readonly string[] = []) =>
      processes.run(
        process.execPath,
        [entry, "mcp", "add", "--agent", "claude-code", "--json", ...args],
        {
          cwd: home,
          env: environment,
        },
      );

    const blocked = await run(privateEntry);
    expect(blocked.exitCode, blocked.stderr).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining(
        "inside the private storage of MSIX package Fixture_123",
      ),
      fieldErrors: [expect.objectContaining({ path: "command" })],
    });
    expect(await readFile(isolatedConfig, "utf8")).toBe(original);
    await expect(
      readFile(`${isolatedConfig}.rea.backup`, "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const allowed = await run(installed);
    expect(allowed.exitCode, allowed.stderr).toBe(0);
    expect(JSON.parse(await readFile(isolatedConfig, "utf8"))).toMatchObject({
      mcpServers: {
        rea: { command: process.execPath, args: [installed, "mcp"] },
        other: { command: "unchanged" },
      },
    });
    expect(await readFile(`${isolatedConfig}.rea.backup`, "utf8")).toBe(
      original,
    );

    const explicit = await run(privateEntry, [
      "--command",
      '"custom executable" mcp',
    ]);
    expect(explicit.exitCode, explicit.stderr).toBe(0);
    expect(JSON.parse(await readFile(isolatedConfig, "utf8"))).toMatchObject({
      mcpServers: { rea: { command: "custom executable", args: ["mcp"] } },
    });
  },
);

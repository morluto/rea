import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import {
  createTestTempDirectory,
  fixturePathExists,
} from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

const command = currentClientRegistrationCommand();

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const lmStudioClient = (home: string) =>
  supportedClients(home, process.platform, {}).find(
    ({ name }) => name === "lm_studio",
  );

const expectedRegistration = (profile?: "compact") => ({
  command: command[0],
  args: command.slice(1),
  ...(profile === undefined
    ? {}
    : { env: { REA_MCP_INPUT_SCHEMA_PROFILE: profile } }),
});

const installedHome = async (layout: "default" | "pointer" | "cache") => {
  const home = await createTestTempDirectory("rea-lm-studio-");
  let directory = join(home, ".lmstudio");
  if (layout === "pointer") {
    directory = await createTestTempDirectory("rea-lm-studio-target-");
    await writeFile(join(home, ".lmstudio-home-pointer"), `${directory}\n`);
  }
  if (layout === "cache") directory = join(home, ".cache", "lm-studio");
  await mkdir(directory, { recursive: true });
  const client = lmStudioClient(home);
  if (client === undefined) throw new Error("missing LM Studio client");
  return {
    home,
    directory,
    client,
    file: clientConfigurationFile(home, client, command),
  };
};

describe("LM Studio home resolution", () => {
  it.each(["default", "pointer", "cache"] as const)(
    "resolves mcp.json in the %s home",
    async (layout) => {
      const { directory, client } = await installedHome(layout);
      expect(client).toMatchObject({
        name: "lm_studio",
        displayName: "LM Studio",
        configPath: join(directory, "mcp.json"),
        markerPath: directory,
        format: "lm_studio",
      });
    },
  );

  it("prefers the home pointer over an existing cache directory", async () => {
    const { home, directory } = await installedHome("pointer");
    await mkdir(join(home, ".cache", "lm-studio"), { recursive: true });
    expect(lmStudioClient(home)?.markerPath).toBe(directory);
  });

  it("refuses invalid UTF-8 instead of redirecting setup to a replacement-character directory", async () => {
    const home = await createTestTempDirectory("rea-lm-studio-invalid-");
    const pointer = join(home, ".lmstudio-home-pointer");
    const other = join(home, "profile-\uFFFD");
    const config = join(other, "mcp.json");
    const original = '{"mcpServers":{"peer":{"command":"keep"}}}';
    await mkdir(other);
    await writeFile(config, original);
    await writeFile(
      pointer,
      Buffer.concat([
        Buffer.from(join(home, "profile-")),
        Buffer.from([0xff, 10]),
      ]),
    );
    const client = lmStudioClient(home);
    if (!client) throw new Error("missing LM Studio client");
    const file = clientConfigurationFile(home, client, command);
    expect(await file.setup()).toEqual({ status: "failed", reason: "path" });
    expect(client).toMatchObject({
      configPath: pointer,
      configPathError: expect.stringContaining("UTF-8"),
    });
    expect(await readFile(config, "utf8")).toBe(original);
    expect(await readdir(other)).toEqual(["mcp.json"]);
    await writeFile(pointer, `\uFEFF${other}\r\n`);
    expect(lmStudioClient(home)).toMatchObject({
      configPath: config,
      markerPath: other,
    });
  });

  it("rejects a non-regular home pointer without waiting for a FIFO writer", async ({
    signal,
  }) => {
    const home = await createTestTempDirectory("rea-lm-studio-pipe-");
    const pointer = join(home, ".lmstudio-home-pointer");
    const execute = promisify(execFile);
    if (process.platform === "win32") await mkdir(pointer);
    else await execute("mkfifo", [pointer], { signal, timeout: 5_000 });
    const clients = new URL(
      "../../../src/application/SupportedClients.ts",
      import.meta.url,
    );
    const { stdout } = await execute(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "--eval",
        `import { supportedClients } from ${JSON.stringify(clients.href)};
           const client = supportedClients(process.argv[1], process.platform, {}).find(({ name }) => name === "lm_studio");
           console.log(JSON.stringify({ configPath: client.configPath, configPathError: client.configPathError }));`,
        home,
      ],
      { signal, timeout: 15_000, killSignal: "SIGKILL" },
    );
    const result: unknown = JSON.parse(stdout);
    expect(result).toMatchObject({
      configPath: pointer,
      configPathError: expect.stringContaining("regular file"),
    });
  });

  it.skipIf(process.platform === "win32")(
    "follows a pointer link to a regular file",
    async () => {
      const home = await createTestTempDirectory("rea-lm-studio-link-");
      const target = join(home, "selected");
      await writeFile(join(home, "location"), `${target}\n`);
      await symlink("location", join(home, ".lmstudio-home-pointer"));
      expect(lmStudioClient(home)).toMatchObject({
        configPath: join(target, "mcp.json"),
        markerPath: target,
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves both fallback profiles when the home pointer link is dangling",
    async () => {
      const { home, directory: cache } = await installedHome("cache");
      const fallback = join(home, ".lmstudio");
      await mkdir(fallback);
      const original = JSON.stringify({
        mcpServers: {
          rea: expectedRegistration(),
          peer: { command: "fixture" },
        },
      });
      for (const directory of [cache, fallback])
        await writeFile(join(directory, "mcp.json"), original);
      const pointer = join(home, ".lmstudio-home-pointer");
      await symlink("absent-location", pointer);
      const client = lmStudioClient(home);
      if (client === undefined) throw new Error("missing LM Studio client");
      const file = clientConfigurationFile(home, client, command);
      expect.soft(client.configPath).toBe(pointer);
      expect.soft(await file.status()).toMatchObject({ state: "unknown" });
      expect
        .soft(await file.setup({ REA_MCP_INPUT_SCHEMA_PROFILE: "compact" }))
        .toEqual({ status: "failed", reason: "path" });
      expect.soft((await file.uninstall()).status).toBe("failed");
      for (const directory of [cache, fallback]) {
        expect
          .soft(await readFile(join(directory, "mcp.json"), "utf8"))
          .toBe(original);
        expect(await readdir(directory)).toEqual(["mcp.json"]);
      }
    },
  );

  it("reports a relative home pointer instead of guessing a home", async () => {
    const home = await createTestTempDirectory("rea-lm-studio-relative-");
    await writeFile(join(home, ".lmstudio-home-pointer"), "lmstudio\n");
    expect(lmStudioClient(home)).toMatchObject({
      configPath: join(home, ".lmstudio-home-pointer"),
      configPathError: expect.stringContaining("absolute"),
    });
  });
});

describe("LM Studio registration lifecycle", () => {
  it.each(["default", "pointer", "cache"] as const)(
    "registers rea with the default input profile in the %s home",
    async (layout) => {
      const { home, directory, file } = await installedHome(layout);
      const pointer = join(home, ".lmstudio-home-pointer");
      const pointerBefore = (await fixturePathExists(pointer))
        ? await readFile(pointer, "utf8")
        : undefined;

      expect((await file.setup()).status).toBe("configured");
      expect(
        JSON.parse(await readFile(join(directory, "mcp.json"), "utf8")),
      ).toEqual({ mcpServers: { rea: expectedRegistration() } });
      expect(await file.status()).toMatchObject({
        state: "aligned",
        command,
      });
      expect(
        (await fixturePathExists(pointer))
          ? await readFile(pointer, "utf8")
          : undefined,
      ).toBe(pointerBefore);
    },
  );

  it("preserves sibling servers, backs up, is idempotent, and uninstalls only rea", async () => {
    const { client, file } = await installedHome("default");
    const original = `{
  "mcpServers": {
    "other": { "command": "other-server", "args": ["--stdio"], "cwd": "/srv" }
  }
}
`;
    await file.write(original);

    expect(await file.setup()).toEqual({
      status: "configured",
      backupPath: `${client.configPath}.rea.backup`,
    });
    const text = await file.read();
    expect(JSON.parse(text)).toEqual({
      mcpServers: {
        other: { command: "other-server", args: ["--stdio"], cwd: "/srv" },
        rea: expectedRegistration(),
      },
    });
    expect(text).not.toContain('"type"');
    expect(text).not.toContain('"timeout"');
    expect(await file.readBackup()).toBe(original);
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.read()).toBe(text);
    expect(await file.status()).toMatchObject({ state: "aligned" });

    expect((await file.uninstall()).status).toBe("removed");
    expect(JSON.parse(await file.read())).toEqual({
      mcpServers: {
        other: { command: "other-server", args: ["--stdio"], cwd: "/srv" },
      },
    });
  });

  it("keeps an explicit compact profile and reports an omitted profile aligned", async () => {
    const { file } = await installedHome("default");
    await file.write(
      JSON.stringify({
        mcpServers: { rea: { command: command[0], args: command.slice(1) } },
      }),
    );
    expect(await file.status()).toMatchObject({ state: "aligned" });

    expect(
      (await file.setup({ REA_MCP_INPUT_SCHEMA_PROFILE: "compact" })).status,
    ).toBe("configured");
    expect(JSON.parse(await file.read()).mcpServers.rea).toEqual(
      expectedRegistration("compact"),
    );
    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.status()).toMatchObject({ state: "aligned" });
  });

  it.each([
    '{"mcpServers": {',
    '{/* comment */ "mcpServers": {}}',
    '{"mcpServers": {},}',
    '﻿{"mcpServers": {}}',
  ])("rejects invalid strict JSON %j without writes", async (original) => {
    const { file } = await installedHome("default");
    await file.write(original);
    expect(await file.setup()).toEqual({
      status: "failed",
      reason: "readback",
    });
    expect(await file.read()).toBe(original);
    await file.expectNoBackup();
  });
});

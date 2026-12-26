import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillDestinations } from "../../../src/application/SetupSkill.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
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

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const zcodePath = (
  home: string,
  platform: NodeJS.Platform = "linux",
  env: Parameters<typeof supportedClients>[2] = {},
) => supportedClients(home, platform, env).find(({ name }) => name === "zcode");

describe("ZCode configuration paths", () => {
  it("resolves the user config file and marker directory", () => {
    expect(zcodePath("/home/a")).toMatchObject({
      name: "zcode",
      displayName: "ZCode",
      configPath: join("/home/a", ".zcode", "cli", "config.json"),
      markerPath: join("/home/a", ".zcode", "cli"),
      discoveryPaths: [join("/home/a", ".zcode", "cli")],
      format: "zcode",
      zcodeFallbackPath: join("/home/a", ".agents", "mcp.json"),
    });
    expect(zcodePath("/Users/a", "darwin")?.configPath).toBe(
      join("/Users/a", ".zcode", "cli", "config.json"),
    );
    expect(zcodePath("C:\\Users\\a", "win32")?.configPath).toBe(
      join("C:\\Users\\a", ".zcode", "cli", "config.json"),
    );
  });

  it("resolves the personal skills directory beside the config root", () => {
    expect(
      skillDestinations("/home/a", ["zcode"], {}, process.platform).map(
        ({ path }) => path,
      ),
    ).toEqual([
      join("/home/a", ".zcode", "skills", "reverse-engineer-anything"),
    ]);
  });
});

const owned = { command: command[0], args: command.slice(1) };

const zcodeClient = async () => {
  const home = await createTestTempDirectory("rea-zcode-");
  const client = zcodePath(home, process.platform);
  if (client?.markerPath === undefined) throw new Error("missing ZCode client");
  await mkdir(client.markerPath, { recursive: true });
  const file = clientConfigurationFile(home, client, command);
  const fallback = join(home, ".agents", "mcp.json");
  return {
    ...file,
    document: async () => JSON.parse(await file.read()),
    writeServers: (servers: object) =>
      file.write(JSON.stringify({ mcp: { servers } })),
    expectMissing: () =>
      expect(file.read()).rejects.toMatchObject({ code: "ENOENT" }),
    uninstallAll: () => runUninstall(false, systemUninstallHost(home)),
    fallback: {
      path: fallback,
      write: async (text: string) => {
        await mkdir(dirname(fallback), { recursive: true });
        await writeFile(fallback, text);
      },
      writeServers: async (servers: object) => {
        const text = `${JSON.stringify({ ui: { keep: true }, mcpServers: servers }, null, 2)}
`;
        await mkdir(dirname(fallback), { recursive: true });
        await writeFile(fallback, text);
        return text;
      },
      read: () => readFile(fallback, "utf8"),
      readBackup: () => readFile(`${fallback}.rea.backup`, "utf8"),
    },
  };
};

describe("ZCode JSON registration", () => {
  it("upserts rea into mcp.servers while preserving unrelated settings", async () => {
    const file = await zcodeClient();
    await file.write(`{
  "mcp": {
    "rea": { "unrelated": true },
    "servers": {
      "other": { "command": "other-server" }
    }
  }
}`);

    expect((await file.setup()).status).toBe("configured");
    const parsed = await file.document();
    expect(parsed.mcp.rea).toEqual({ unrelated: true });
    expect(parsed.mcp.servers.other).toEqual({ command: "other-server" });
    expect(parsed.mcp.servers.rea).toEqual(owned);

    expect(await file.setup()).toEqual({
      status: "unchanged",
    });
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
  });

  it("creates the mcp.servers table in an existing config without servers", async () => {
    const file = await zcodeClient();
    await file.write(JSON.stringify({ ui: { theme: "dark" } }, null, 2));
    expect((await file.setup()).status).toBe("configured");
    const parsed = await file.document();
    expect(parsed.ui).toEqual({ theme: "dark" });
    expect(parsed.mcp.servers.rea).toEqual(owned);
  });

  it("registers into an empty config file", async () => {
    const file = await zcodeClient();
    await file.write("");
    expect((await file.setup()).status).toBe("configured");
    const parsed = await file.document();
    expect(parsed.mcp.servers.rea).toEqual(owned);
  });

  it("removes only the rea entry on uninstall", async () => {
    const file = await zcodeClient();
    await file.write(
      JSON.stringify(
        { mcp: { servers: { other: { command: "other-server" } } } },
        null,
        2,
      ),
    );
    await file.setup();

    expect((await file.uninstall()).status).toBe("removed");
    const parsed = await file.document();
    expect(parsed.mcp.servers.other).toEqual({ command: "other-server" });
    expect(parsed.mcp.servers.rea).toBeUndefined();
  });
});

describe("ZCode .agents fallback preservation", () => {
  it.each([
    [undefined, "1e+03"],
    ['{"ui":9007199254740995}', "1e+03"],
    ['{"mcp":{"theme":"night"}}', "-0"],
    ['{"mcp":{"servers":{}}}', "-0"],
  ] as const)(
    "preserves effective fallback number tokens with native config %s",
    async (original, token) => {
      const file = await zcodeClient();
      if (original !== undefined) await file.write(original);
      const fallback = `{"mcpServers":{"ignored":{"command":"shadowed"}},"mcpServers":{
        "rea":{"command":"shadowed"},
        "other":{"command":"shadowed"},
        "oth\\u0065r":{"command":"shadowed","command":"peer","metadata":[9007199254740993,${token}]},
        "rea":{"command":"npx","args":["-y","rea-agents@6.6.0","mcp"],"id":9007199254740997}
      }}`;
      await file.fallback.write(fallback);

      expect(await file.setup()).toMatchObject({
        status: "configured",
      });
      const native = await file.read();
      expect(native).toContain("9007199254740993");
      expect(native).toContain(token);
      expect(native).toContain("9007199254740997");
      expect(native).not.toContain("shadowed");
      if (original !== undefined) {
        expect(await file.readBackup()).toBe(original);
        if (original.includes("ui"))
          expect(native).toContain("9007199254740995");
        if (original.includes("theme"))
          expect(JSON.parse(native).mcp.theme).toBe("night");
      }
      const servers = JSON.parse(native).mcp.servers;
      expect(servers.other.command).toBe("peer");
      expect(servers.other.metadata[1]).toBe(Number(token));
      expect(servers.rea.command).toBe(command[0]);
      expect(await file.fallback.read()).toBe(fallback);
      expect(await file.setup()).toEqual({
        status: "unchanged",
      });
    },
  );

  it.each([undefined, '{"ui":{"theme":"dark"}}\n', '{"mcp":{"servers":{}}}\n'])(
    "migrates fallback servers with native config %s",
    async (original) => {
      const file = await zcodeClient();
      if (original !== undefined) await file.write(original);
      await file.fallback.write(
        JSON.stringify(
          {
            mcpServers: {
              other: { command: "other-server", env: { TOKEN: "x" } },
              rea: {
                command: "npx",
                args: ["-y", "rea-agents@6.6.0", "mcp"],
                env: {
                  REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
                  GHIDRA_INSTALL_DIR: "/caller/ghidra",
                  CALLER_CHOICE: "keep-me",
                },
              },
            },
          },
          null,
          2,
        ),
      );

      expect((await file.setup()).status).toBe("configured");
      const parsed = await file.document();
      expect(parsed.mcp.servers.other).toEqual({
        command: "other-server",
        env: { TOKEN: "x" },
      });
      expect(parsed.mcp.servers.rea).toEqual({
        ...owned,
        env: {
          REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
          GHIDRA_INSTALL_DIR: "/caller/ghidra",
          CALLER_CHOICE: "keep-me",
        },
      });
      if (original !== undefined) {
        expect(await file.readBackup()).toBe(original);
        if (JSON.parse(original).ui !== undefined)
          expect(parsed.ui).toEqual({ theme: "dark" });
      }
      expect(JSON.parse(await file.fallback.read()).mcpServers.other).toEqual({
        command: "other-server",
        env: { TOKEN: "x" },
      });
      expect(await file.setup()).toEqual({
        status: "unchanged",
      });
    },
  );

  it("leaves an existing native table alone instead of merging the fallback", async () => {
    const file = await zcodeClient();
    await file.fallback.write(
      JSON.stringify(
        { mcpServers: { shared: { command: "fallback-server" } } },
        null,
        2,
      ),
    );
    await file.write(
      JSON.stringify(
        { mcp: { servers: { existing: { command: "existing-server" } } } },
        null,
        2,
      ),
    );

    expect((await file.setup()).status).toBe("configured");
    const parsed = await file.document();
    expect(parsed.mcp.servers.existing).toEqual({
      command: "existing-server",
    });
    expect(parsed.mcp.servers.rea).toEqual(owned);
    expect(parsed.mcp.servers.shared).toBeUndefined();
  });
});

describe("ZCode fallback uninstall", () => {
  it.each(["comment", "trailing-comma", "bom"])(
    "edits the owner's dialect instead of ZCode's strict fallback syntax: %s",
    async (mode) => {
      const file = await zcodeClient();
      const valid = await file.fallback.writeServers({
        rea: owned,
        other: { command: "other-server" },
      });
      const original =
        mode === "comment"
          ? `// unsupported comment\n${valid}`
          : mode === "bom"
            ? `\uFEFF${valid}`
            : valid.replace(/\}\s*$/u, ",}");
      await file.fallback.write(original);
      const result = await file.uninstallAll();
      expect(result.status).toBe("complete");
      expect(result.items).toContainEqual(
        expect.objectContaining({ name: "freebuff", status: "removed" }),
      );
      expect(
        result.items
          .find(({ name }) => name === "zcode")
          ?.actions?.map(({ status }) => status),
      ).toContain("removed");
      const edited = await file.fallback.read();
      expect(edited).not.toContain('"rea"');
      expect(edited).toContain("other-server");
      expect(await file.fallback.readBackup()).toBe(original);
    },
  );

  it("removes the REA-owned fallback entry with the native registration", async () => {
    const file = await zcodeClient();
    await file.writeServers({ rea: owned });
    const original = await file.fallback.writeServers({
      rea: owned,
    });

    const result = await file.uninstallAll();

    expect(result.status).toBe("complete");
    expect(result.items.find(({ name }) => name === "zcode")?.status).toBe(
      "removed",
    );
    const native = await file.document();
    expect(native.mcp.servers).toEqual({});
    const fallback = JSON.parse(await file.fallback.read());
    expect(fallback).toEqual({
      ui: { keep: true },
      mcpServers: {},
    });
    expect(await file.fallback.readBackup()).toBe(original);
  });

  it.each([
    { rea: { command: "/usr/bin/false" } },
    { rea: owned, other: { command: "other-server" } },
  ])("refuses to activate retained fallback servers: %j", async (servers) => {
    const file = await zcodeClient();
    const native = JSON.stringify({ mcp: { servers: { rea: owned } } });
    await file.write(native);
    const fallback = await file.fallback.writeServers(servers);
    const cursor = supportedClients(file.home, HOST_PLATFORM.platform).find(
      ({ name }) => name === "cursor",
    );
    if (cursor === undefined) throw new Error("missing Cursor client");
    await mkdir(dirname(cursor.configPath), { recursive: true });
    const otherClient = JSON.stringify({ mcpServers: { rea: owned } });
    await writeFile(cursor.configPath, otherClient);
    const result = await file.uninstallAll();
    expect(result.status).toBe("failed");
    expect(await file.read()).toBe(native);
    expect(await file.fallback.read()).toBe(fallback);
    expect(await readFile(cursor.configPath, "utf8")).toBe(otherClient);
    await file.expectNoBackup();
    await expect(
      readFile(`${cursor.configPath}.rea.backup`),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses last-native removal when the fallback cannot be interpreted", async () => {
    const file = await zcodeClient();
    const native = JSON.stringify({ mcp: { servers: { rea: owned } } });
    await file.write(native);
    await file.fallback.write("{invalid");
    const result = await file.uninstallAll();
    expect(result.status).toBe("failed");
    expect(await file.read()).toBe(native);
    expect(await file.fallback.read()).toBe("{invalid");
  });

  it("removes the owned server when another native server keeps the fallback inactive", async () => {
    const file = await zcodeClient();
    await file.writeServers({ rea: owned, other: { command: "other-server" } });
    const fallback = await file.fallback.writeServers({
      rea: { command: "/usr/bin/false" },
    });
    const result = await file.uninstallAll();
    expect(result.status).toBe("complete");
    expect((await file.document()).mcp.servers).toEqual({
      other: { command: "other-server" },
    });
    expect(await file.fallback.read()).toBe(fallback);
  });

  it("removes a fallback-only REA entry and keeps a foreign rea entry", async () => {
    for (const [servers, expected] of [
      [{ rea: owned }, {}],
      [
        { rea: { command: "someone-else" } },
        { rea: { command: "someone-else" } },
      ],
    ] as const) {
      const file = await zcodeClient();
      await file.fallback.writeServers(servers);

      expect((await file.uninstallAll()).status).toBe("complete");
      expect(JSON.parse(await file.fallback.read()).mcpServers).toEqual(
        expected,
      );
    }
  });
});

describe("ZCode fallback admission", () => {
  it.each([{ PORT: 123 }, { REA_MCP_INPUT_SCHEMA_PROFILE: "unknown" }])(
    "refuses malformed fallback REA environment %j before native writes",
    async (env) => {
      const file = await zcodeClient();
      const original = JSON.stringify({
        mcpServers: {
          rea: { command: "npx", args: ["-y", "rea-agents@6.6.0", "mcp"], env },
        },
      });
      await file.fallback.write(original);
      expect(await file.inspect()).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining(
          Object.keys(env)[0] ?? "environment",
        ),
      });
      expect(await file.setup()).toEqual({
        status: "failed",
        reason: "readback",
      });
      await file.expectMissing();
      expect(await file.fallback.read()).toBe(original);
    },
  );

  it.each([
    ['{"mcpServers":{/* comment */"peer":{}}}', "readback"],
    ['{"mcpServers":{"peer":{},}}', "readback"],
    ['\uFEFF{"mcpServers":{"peer":{}}}', "readback"],
    ["{ not json", "readback"],
    ['{"mcpServers":{"rea":{"command":"foreign"}}}', "registration_ownership"],
  ])("leaves an inadmissible fallback untouched: %s", async (text, reason) => {
    const file = await zcodeClient();
    await file.fallback.write(text);
    expect(await file.inspect()).toMatchObject({ status: "invalid" });
    expect(await file.setup()).toMatchObject({ status: "failed", reason });
    await file.expectMissing();
    expect(await file.fallback.read()).toBe(text);
  });

  it.each([
    { kind: "directory", create: (path: string) => mkdir(path) },
    ...(process.platform === "win32"
      ? []
      : [
          {
            kind: "FIFO",
            create: (path: string) => promisify(execFile)("mkfifo", [path]),
          },
        ]),
  ])(
    "fails closed without blocking on a $kind fallback",
    async ({ create }) => {
      const file = await zcodeClient();
      await mkdir(dirname(file.fallback.path), { recursive: true });
      await create(file.fallback.path);

      expect(await file.setup()).toEqual({
        status: "failed",
        reason: "readback",
      });
      await file.expectMissing();
      expect(await file.inspect()).toMatchObject({ status: "invalid" });
    },
  );
});

describe("ZCode disabled registrations", () => {
  it("reports enable: false as stale and repairs it on setup", async () => {
    const file = await zcodeClient();
    await file.write(
      JSON.stringify(
        {
          mcp: {
            servers: {
              rea: {
                ...owned,
                enable: false,
              },
            },
          },
        },
        null,
        2,
      ),
    );
    expect(await file.status()).toMatchObject({
      state: "stale",
      remediation: expect.stringContaining("rea setup"),
    });
    expect(await file.status()).not.toHaveProperty("manual_conflict");

    expect((await file.setup()).status).toBe("configured");
    expect(await file.status()).toMatchObject({
      state: "aligned",
      command,
    });
  });

  it("reports the effective same-scope fallback registration and source path", async () => {
    const file = await zcodeClient();
    await file.fallback.writeServers({
      rea: owned,
    });

    expect(await file.status()).toMatchObject({
      config_path: file.fallback.path,
      command,
      state: "aligned",
    });
  });

  it("reports a selected fallback parse failure as invalid at its source path", async () => {
    const file = await zcodeClient();
    await file.fallback.write("{ malformed");

    expect(await file.status()).toMatchObject({
      config_path: file.fallback.path,
      state: "invalid",
    });
  });

  it("reports disabled fallback registrations as stale at the fallback path", async () => {
    const file = await zcodeClient();
    await file.fallback.writeServers({
      rea: { ...owned, enable: false },
    });

    expect(await file.status()).toMatchObject({
      config_path: file.fallback.path,
      command,
      state: "stale",
      manual_conflict: "shared_disabled_activation",
    });
  });

  it("prefers a nonempty native server table over the fallback", async () => {
    const file = await zcodeClient();
    await file.fallback.writeServers({
      rea: { command: "fallback-command", args: ["mcp"] },
    });
    await file.write(
      JSON.stringify({
        mcp: {
          servers: { rea: owned },
        },
      }),
    );

    expect(await file.status()).toMatchObject({
      config_path: file.client.configPath,
      command,
      state: "aligned",
    });
  });
});

describe("ZCode strict native JSON", () => {
  it.each(['{ // comment\n "mcp": {}}', '{"mcp":{},}', "\uFEFF{}"])(
    "rejects unreadable native syntax without modifying %s",
    async (original) => {
      const file = await zcodeClient();
      await file.write(original);
      expect(await file.inspect()).toMatchObject({ status: "invalid" });
      expect(await file.setup()).toEqual({
        status: "failed",
        reason: "readback",
      });
      expect(await file.read()).toBe(original);
      await file.expectNoBackup();
      expect(await file.status()).toMatchObject({ state: "invalid" });
    },
  );
});

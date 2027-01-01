import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";

const ownedLauncher = [
  "npx",
  "-y",
  `${PRODUCT_IDENTITY.packageName}@6.6.0`,
  "mcp",
] as const;

const codexSource = (invalid: string): string =>
  [
    'caller_root = "keep"',
    "[mcp_servers.rea]",
    `command = "${ownedLauncher[0]}"`,
    `args = ${JSON.stringify(ownedLauncher.slice(1))}`,
    invalid,
    "[mcp_servers.peer]",
    'command = "peer"',
    "args = []",
    "",
  ].join("\n");

it.each([
  {
    client: "codex",
    path: ".codex/config.toml",
    invalid: "invalid tool policy",
    source: codexSource('enabled_tools = "not-an-array"'),
    parse: (text: string): unknown => parseToml(text),
    remaining: {
      caller_root: "keep",
      mcp_servers: { peer: { command: "peer", args: [] } },
    },
  },
  {
    client: "codex",
    path: ".codex/config.toml",
    invalid: "a nonpositive startup timeout",
    source: codexSource("startup_timeout_sec = 0"),
    parse: (text: string): unknown => parseToml(text),
    remaining: {
      caller_root: "keep",
      mcp_servers: { peer: { command: "peer", args: [] } },
    },
  },
  {
    client: "opencode",
    path: ".config/opencode/opencode.json",
    invalid: "a non-string environment value",
    source: JSON.stringify({
      caller_root: "keep",
      mcp: {
        servers: {
          rea: {
            type: "local",
            command: [...ownedLauncher],
            environment: { CALLER_SETTING: 42 },
          },
          peer: { type: "local", command: ["peer"] },
        },
      },
    }),
    parse: (text: string): unknown => JSON.parse(text),
    remaining: {
      caller_root: "keep",
      mcp: { servers: { peer: { type: "local", command: ["peer"] } } },
    },
  },
  {
    client: "opencode",
    path: ".config/opencode/opencode.json",
    invalid: "a remote transport beside its launcher",
    source: JSON.stringify({
      caller_root: "keep",
      mcp: {
        servers: {
          rea: {
            type: "remote",
            url: "https://caller.example/mcp",
            command: [...ownedLauncher],
          },
          peer: { type: "local", command: ["peer"] },
        },
      },
    }),
    parse: (text: string): unknown => JSON.parse(text),
    remaining: {
      caller_root: "keep",
      mcp: { servers: { peer: { type: "local", command: ["peer"] } } },
    },
  },
])(
  "removes the owned $client registration despite $invalid",
  async (sample) => {
    const home = await createTestTempDirectory("rea-registration-ownership-");
    const configPath = join(home, sample.path);
    const environment = {
      CODEX_HOME: join(home, ".codex"),
      XDG_CONFIG_HOME: join(home, ".config"),
    };
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, sample.source);
    const statuses = await readClientRegistrationStatuses(home, undefined, {
      platform: HOST_PLATFORM.platform,
      environment,
    });
    expect(
      statuses.find(({ client }) => client === sample.client),
    ).toMatchObject({
      state: "invalid",
    });
    const host = systemUninstallHost(home, undefined, environment);
    try {
      const client = (await host.clients()).find(
        (client) =>
          client.name === sample.client && client.configPath === configPath,
      );
      if (client === undefined)
        throw new Error("Expected the configured client");
      expect(await host.removeClient(client)).toMatchObject({
        name: sample.client,
        status: "removed",
      });
      expect(sample.parse(await readFile(configPath, "utf8"))).toEqual(
        sample.remaining,
      );
      expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(
        sample.source,
      );
      expect((await readdir(dirname(configPath))).sort()).toEqual([
        basename(configPath),
        `${basename(configPath)}.rea.backup`,
      ]);
    } finally {
      expect(await host.close?.()).toBeUndefined();
    }
  },
);

it.each([
  ["rea", "restore the launcher at its original path"],
  ["rea-agents", "restore the launcher at its original path"],
  ["another-tool", "not REA-owned"],
])(
  "explains a retained registration for %s without changing it",
  async (binary, detail) => {
    const home = await createTestTempDirectory("rea-retained-launcher-");
    const configPath = join(home, ".claude.json");
    const command =
      binary === "another-tool"
        ? binary
        : join(home, ".nix-profile", "bin", binary);
    const source = JSON.stringify({
      mcpServers: {
        rea: { command, args: ["mcp"] },
        peer: { command: "peer", args: [] },
      },
    });
    await writeFile(configPath, source);
    const host = systemUninstallHost(home, undefined, {});
    try {
      const client = (await host.clients()).find(
        (candidate) =>
          candidate.name === "claude_code" &&
          candidate.configPath === configPath,
      );
      if (client === undefined)
        throw new Error("Expected the configured client");
      const result = await host.removeClient(client);
      expect(result).toMatchObject({
        status: "retained",
        detail: expect.stringContaining(detail),
      });
      if (binary !== "another-tool") {
        expect(result.detail).toContain("could not verify");
        expect(result.detail).toContain("rea uninstall");
        expect(result.detail).not.toContain(command);
      }
      expect(await readFile(configPath, "utf8")).toBe(source);
      expect(await readdir(home)).not.toContain(".claude.json.rea.backup");
    } finally {
      expect(await host.close?.()).toBeUndefined();
    }
  },
);

const currentCommand = currentClientRegistrationCommand({
  platform: process.platform,
});
const currentScript = currentCommand[1]!;
const reaManifest = { name: "rea-agents", bin: { rea: "scripts/rea.mjs" } };

const installPackage = async (
  root: string,
  manifest: Readonly<Record<string, unknown>> | string,
): Promise<string> => {
  const script = join(root, "scripts", "rea.mjs");
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, "");
  await writeFile(
    join(root, "package.json"),
    typeof manifest === "string" ? manifest : JSON.stringify(manifest),
  );
  return script;
};

describe("a registration of another copy of the running REA build", () => {
  const dependency = "rea-fixture-dependency";
  const installBuild = async (
    modules: string,
    {
      mcpEntry = 'import "./chunk-A1b2C3.js";',
      missing = "",
      dependencies = true,
    } = {},
  ): Promise<string> => {
    const root = join(modules, "rea-agents");
    const script = await installPackage(root, {
      ...reaManifest,
      version: "7.2.0",
      dependencies: { [dependency]: "1.0.0" },
      files: [
        "dist",
        "npm-shrinkwrap.json",
        "scripts/lib/runtime-admission.mjs",
      ],
    });
    await mkdir(join(root, "dist", "mcp"), { recursive: true });
    await writeFile(join(root, "dist", "mcp", "main.js"), mcpEntry);
    await mkdir(join(root, "dist", "cli-runtime"));
    await mkdir(join(root, "scripts", "lib"));
    for (const file of [
      "dist/mcp/chunk-A1b2C3.js",
      "dist/cli-runtime/cliBuiltinArguments.js",
      "scripts/lib/runtime-admission.mjs",
    ])
      if (file !== missing) await writeFile(join(root, file), "");
    if (dependencies) {
      await mkdir(join(modules, dependency));
      await writeFile(join(modules, dependency, "package.json"), "{}");
    }
    return script;
  };
  const cacheEntry = (home: string, key: string) =>
    join(home, "npm-cache", "_npx", key, "node_modules");
  const inspect = async (
    saved: Parameters<typeof installBuild>[1],
    interpreter?: (home: string) => Promise<string>,
  ) => {
    const home = await createTestTempDirectory("rea-same-build-");
    const running = await installBuild(cacheEntry(home, "af752b90495482d7"));
    await writeFile(join(dirname(running), "unpublished-build-step.mjs"), "");
    const script = await installBuild(
      cacheEntry(home, "9b9809298fe40d2c"),
      saved,
    );
    const client = supportedClients(home, process.platform, {}).find(
      ({ name }) => name === "claude_code",
    );
    if (client === undefined) throw new Error("Expected Claude Code");
    const file = clientConfigurationFile(home, client, [
      process.execPath,
      running,
      "mcp",
    ]);
    await file.write(
      JSON.stringify({
        mcpServers: {
          rea: {
            command: (await interpreter?.(home)) ?? process.execPath,
            args: [script, "mcp"],
          },
        },
      }),
    );
    const status = (
      await readClientRegistrationStatuses(home, running, {
        platform: process.platform,
        environment: {},
      })
    ).find(({ client: name }) => name === client.name);
    return { file, running, status };
  };

  it("is ready, and setup can still move it to the running copy", async () => {
    const { file, running, status } = await inspect({});
    expect(status).toMatchObject({
      command_identity: "owned",
      state: "aligned",
      remediation: null,
    });
    expect((await file.setup()).status).toBe("configured");
    expect(JSON.parse(await file.read())).toMatchObject({
      mcpServers: {
        rea: { command: process.execPath, args: [running, "mcp"] },
      },
    });
  });

  it.each([
    [
      "is another build of that version",
      { mcpEntry: 'import "./chunk-Z.js";' },
    ],
    ["is missing a server file", { missing: "dist/mcp/chunk-A1b2C3.js" }],
    [
      "is missing a command file",
      { missing: "dist/cli-runtime/cliBuiltinArguments.js" },
    ],
    [
      "is missing a launcher file",
      { missing: "scripts/lib/runtime-admission.mjs" },
    ],
    ["is missing a dependency", { dependencies: false }],
  ])("is stale when it %s", async (_label, saved) => {
    expect((await inspect(saved)).status).toMatchObject({
      command_identity: "owned",
      state: "stale",
      remediation: expect.stringContaining("another installed rea-agents"),
    });
  });

  it("is stale when it uses another runtime", async () => {
    const { status } = await inspect({}, async (home) => {
      const path = join(home, "other-runtime");
      await writeFile(path, "");
      return path;
    });
    expect(status).toMatchObject({ command_identity: "owned", state: "stale" });
  });
});

describe("saved launcher ownership", () => {
  const registered = async (
    launch: (home: string) => Promise<readonly [string, string]>,
  ) => {
    const home = await createTestTempDirectory("rea-saved-launcher-");
    const client = supportedClients(home, process.platform, {}).find(
      ({ name }) => name === "claude_code",
    );
    if (client === undefined) throw new Error("Expected Claude Code");
    const file = clientConfigurationFile(home, client, currentCommand);
    const [command, script] = await launch(home);
    const original = JSON.stringify({
      mcpServers: {
        rea: { command, args: [script, "mcp"], env: { CUSTOM: "keep" } },
        peer: { command: "peer" },
      },
    });
    await file.write(original);
    return { file, original };
  };
  const runtime = async (home: string, state: string) => {
    if (state === "current") return process.execPath;
    const path = join(home, "old-runtime", "node");
    if (state === "other") {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
    }
    return path;
  };
  const npx = ["npm-cache", "_npx", "af752b90495482d7", "node_modules"];
  const cli = ["rea-agents", "scripts", "rea.mjs"];
  const installed = "another installed rea-agents package or runtime";
  const npxRemoved =
    "npx cache entry that npm has removed. Run npx rea-agents@latest setup";
  const bunRemoved =
    "The saved REA launcher has disappeared from the Bun cache. Run npx rea-agents@latest setup";

  it.each([
    ["this script under another runtime", "other", undefined, installed],
    ["another installed package", "current", "installed", installed],
    ["another package and runtime", "other", "installed", installed],
    ["another package whose Node is gone", "removed", "installed", installed],
    ["a removed npx entry", "current", [...npx, ...cli], npxRemoved],
    ["a removed npx entry and Node", "removed", [...npx, ...cli], npxRemoved],
    ["a removed npx rea alias", "removed", [...npx, ".bin", "rea"], npxRemoved],
    [
      "a removed npx rea-agents alias",
      "current",
      [...npx, ".bin", "rea-agents"],
      npxRemoved,
    ],
    [
      "a removed temporary Bun entry",
      "removed",
      ["bunx-501-rea-agents@latest", "node_modules", ...cli],
      bunRemoved,
    ],
    [
      "a removed private Bun entry",
      "current",
      [
        ".bun",
        "install",
        "cache",
        ".bunx-501",
        "rea-agents@7.1.0",
        "node_modules",
        ...cli,
      ],
      bunRemoved,
    ],
  ] as const)(
    "refreshes %s and keeps the caller's settings",
    async (_label, state, script, remediation) => {
      const { file, original } = await registered(async (home) => [
        await runtime(home, state),
        script === undefined
          ? currentScript
          : script === "installed"
            ? await installPackage(
                join(home, "node_modules", "rea-agents"),
                reaManifest,
              )
            : join(home, ...script),
      ]);
      expect(await file.status()).toMatchObject({
        command_identity: "owned",
        state: "stale",
        remediation: expect.stringContaining(remediation),
      });
      expect((await file.setup()).status).toBe("configured");
      expect(JSON.parse(await file.read())).toMatchObject({
        mcpServers: {
          rea: {
            command: process.execPath,
            args: [currentScript, "mcp"],
            env: { CUSTOM: "keep" },
          },
          peer: { command: "peer" },
        },
      });
      expect(await file.readBackup()).toBe(original);
    },
  );

  const expectRefusal = async (
    { file, original }: Awaited<ReturnType<typeof registered>>,
    identity: string,
  ) => {
    expect(await file.inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining(`${identity} ownership`),
    });
    expect((await file.setup()).status).toBe("failed");
    expect(await file.read()).toBe(original);
    await file.expectNoBackup();
  };

  it.each([
    [
      "another package name",
      ["node_modules", "rea-agents"],
      { ...reaManifest, name: "other-agents" },
      "foreign",
    ],
    ["a source checkout", ["checkout", "rea-agents"], reaManifest, "foreign"],
    [
      "a different CLI script",
      ["node_modules", "rea-agents"],
      { ...reaManifest, bin: { rea: "scripts/other.mjs" } },
      "foreign",
    ],
    [
      "an unparseable REA manifest",
      ["node_modules", "rea-agents"],
      '{"name":"rea-agents",',
      "unknown",
    ],
  ] as const)(
    "refuses to replace a launcher of %s",
    async (_label, root, manifest, identity) => {
      await expectRefusal(
        await registered(async (home) => [
          process.execPath,
          await installPackage(join(home, ...root), manifest),
        ]),
        identity,
      );
    },
  );

  it.each([
    ["a global install", ["lib", "node_modules", ...cli]],
    [
      "a non-npx cache key",
      ["_npx", "af752b90", "node_modules", ".bin", "rea"],
    ],
    ["another package in npx", [...npx, "other-agents", "scripts", "rea.mjs"]],
    ["another bin in npx", [...npx, ".bin", "other"]],
    [
      "a REA dependency of another bunx package",
      ["bunx-501-other-agents@latest", "node_modules", ...cli],
    ],
    [
      "a REA alias of another bunx package",
      ["bunx-501-other-agents@latest", "node_modules", ".bin", "rea"],
    ],
    [
      "another bin in a REA bunx package",
      ["bunx-501-rea-agents@latest", "node_modules", ".bin", "other"],
    ],
  ])("refuses to replace a removed launcher of %s", async (_label, script) => {
    await expectRefusal(
      await registered(async (home) => [
        await runtime(home, "other"),
        join(home, ...script),
      ]),
      "unknown",
    );
  });

  it.skipIf(process.platform === "win32")(
    "refuses a launcher that Node and native traversal resolve to different scripts",
    async () => {
      await expectRefusal(
        await registered(async (home) => {
          const root = join(home, "pkg", "node_modules", "rea-agents");
          await installPackage(root, reaManifest);
          await mkdir(join(root, "lib"));
          await installPackage(join(home, "foreign"), { name: "foreign" });
          await symlink(
            join(root, "lib"),
            join(home, "foreign", "link"),
            "dir",
          );
          return [
            await runtime(home, "other"),
            `${home}/foreign/link/../scripts/rea.mjs`,
          ];
        }),
        "unknown",
      );
    },
  );
});

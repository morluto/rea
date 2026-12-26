import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { err, ok, type Result } from "../domain/result.js";
import { safeParseJson } from "../domain/safeJson.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  UpdateCommandRunner,
  type UpdateCommandFailure,
} from "./UpdateCommandRunner.js";
import { runUpdate, type UpdateInstallation } from "./Update.js";
import { systemUpdateHost } from "./UpdateRuntime.js";

const installation = {
  manager: "npm",
  prefix: "/opt/rea",
  packageRoot: "/opt/rea/lib/node_modules/rea-agents",
} as const;

const lookup = async (
  response: Result<string, UpdateCommandFailure>,
  selected: typeof installation | null = installation,
) => {
  const probe = vi
    .spyOn(UpdateCommandRunner.prototype, "runProbe")
    .mockResolvedValue(response);
  const host = systemUpdateHost();
  try {
    const result = await host.latestVersion(selected ?? undefined);
    return { result, command: probe.mock.calls[0]?.[0] };
  } finally {
    await host.close?.();
    probe.mockRestore();
  }
};

it("directs a Nix store installation back to its owner before probing package managers", async () => {
  const probe = vi
    .spyOn(UpdateCommandRunner.prototype, "runProbe")
    .mockResolvedValue(ok("9.9.9"));
  try {
    const host = systemUpdateHost(
      "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-rea-agents-7.1.0/lib/rea-agents/",
      "/fixture",
      {},
      "linux",
    );
    expect(await runUpdate("7.1.0", host)).toMatchObject({
      status: "failed",
      reason: "managed-installation",
      latestVersion: null,
      remediation: expect.stringContaining("Nix"),
    });
    expect(probe).not.toHaveBeenCalled();
  } finally {
    probe.mockRestore();
  }
});

it.each(["/nix/store-backup/rea", "/nix/store/../outside/rea"])(
  "does not identify a similar path as a Nix store installation (%s)",
  async (root) => {
    const host = systemUpdateHost(root, "/fixture", {}, "linux");
    try {
      expect(await host.installation()).toBeUndefined();
    } finally {
      await host.close?.();
    }
  },
);

it("disables workspace selection for both global npm installation probes", async () => {
  const prefix = await createTestTempDirectory("rea-npm-global-");
  const root = join(prefix, "node_modules");
  const packageRoot = join(root, PRODUCT_IDENTITY.packageName);
  await mkdir(packageRoot, { recursive: true });
  const host = systemUpdateHost(packageRoot, prefix, {
    BUN_INSTALL_GLOBAL_DIR: join(prefix, "bun"),
    npm_config_workspaces: "true",
    IN_NIX_SHELL: "pure",
  });
  const probe = vi
    .spyOn(UpdateCommandRunner.prototype, "runProbe")
    .mockResolvedValueOnce(ok(root))
    .mockResolvedValueOnce(ok(prefix));
  try {
    expect(await host.installation()).toMatchObject({ manager: "npm", prefix });
    expect(probe.mock.calls.map(([command]) => command)).toEqual([
      ["npm", "root", "--global", "--workspaces=false"],
      ["npm", "prefix", "--global", "--workspaces=false"],
    ]);
  } finally {
    probe.mockRestore();
    await host.close?.();
  }
});

describe("npm latest release metadata", () => {
  it.each(['"6.0.0"', '[\n  "6.0.0"\n]\n'])(
    "accepts a scalar or singleton-array response: %j",
    async (metadata) => {
      expect((await lookup(ok(metadata))).result).toEqual(ok("6.0.0"));
    },
  );

  it.each([
    ["empty array", "[]"],
    ["multiple versions", '["6.0.0", "6.0.1"]'],
    ["empty version", '[""]'],
    ["number", "6"],
    ["object", '{"version":"6.0.0"}'],
    ["null", "null"],
  ])("rejects %s response data", async (_description, metadata) => {
    const { result } = await lookup(ok(metadata));
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "invalid-metadata" },
    });
    if (result.ok || result.error.kind !== "invalid-metadata")
      throw new Error("Expected invalid metadata");
    expect(result.error.detail).toMatch(
      /version string.*single-element version array/i,
    );
  });

  it("preserves malformed JSON separately from a wrong metadata shape", async () => {
    const metadata = '"6.0.0';
    const decoded = safeParseJson(metadata);
    if (decoded.ok) throw new Error("Expected malformed JSON");
    expect((await lookup(ok(metadata))).result).toEqual(
      err({ kind: "invalid-metadata", detail: decoded.error }),
    );
  });

  it("keeps command failures distinct from rejected metadata", async () => {
    expect(
      (
        await lookup(
          err({ kind: "execution", detail: "npm registry returned HTTP 503" }),
        )
      ).result,
    ).toEqual(
      err({ kind: "unavailable", detail: "npm registry returned HTTP 503" }),
    );
    expect(
      (await lookup(err({ kind: "launch", detail: "npm missing" }))).result,
    ).toEqual(
      err({
        kind: "package-manager-unavailable",
        manager: "npm",
        detail: "npm missing",
      }),
    );
  });

  it("queries @latest independently of the default npm tag with and without a prefix", async () => {
    const selected = await lookup(ok('"6.0.0"'));
    expect(selected.command).toEqual([
      "npm",
      "view",
      "--global",
      "--workspaces=false",
      "--prefix",
      installation.prefix,
      `${PRODUCT_IDENTITY.packageName}@latest`,
      "dist-tags.latest",
      "--json",
      "--fetch-retries=0",
      "--fetch-timeout=10000",
    ]);
    const unspecified = await lookup(ok('"6.0.0"'), null);
    expect(unspecified.command).toEqual([
      "npm",
      "view",
      "--global",
      "--workspaces=false",
      `${PRODUCT_IDENTITY.packageName}@latest`,
      "dist-tags.latest",
      "--json",
      "--fetch-retries=0",
      "--fetch-timeout=10000",
    ]);
  });
});

describe("Windows npm updates", () => {
  it("stops before replacing the Node executable and explains how to update from another installation", async () => {
    const packageRoot = dirname(await realpath(process.execPath)).toUpperCase();
    const prefix = String.raw`C:\Example Prefix`;
    const install = vi
      .spyOn(UpdateCommandRunner.prototype, "runInstall")
      .mockResolvedValue(ok(""));
    const host = systemUpdateHost(undefined, undefined, {}, "win32");
    try {
      const result = await runUpdate("7.0.0", {
        ...host,
        installation: async () => ({ manager: "npm", packageRoot, prefix }),
        latestVersion: async () => ok("7.1.0"),
        installedVersion: async () => {
          throw new Error("unexpected verification");
        },
      });
      expect(install).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: "failed", reason: "install" });
      expect(result).toHaveProperty(
        "remediation",
        expect.stringContaining("npm prefix --global"),
      );
      expect(result).toHaveProperty(
        "remediation",
        expect.stringContaining(prefix),
      );
      expect(result).toHaveProperty(
        "remediation",
        expect.stringContaining("rea-agents@7.1.0"),
      );
      expect(result).toHaveProperty(
        "remediation",
        expect.not.stringContaining("rerun rea update"),
      );
    } finally {
      install.mockRestore();
    }
  });
  it("checks the launcher from the same npm prefix and keeps the other verification paths", async () => {
    const prefix = String.raw`C:\Example Prefix`;
    const packageRoot = win32.join(
      prefix,
      "node_modules",
      PRODUCT_IDENTITY.packageName,
    );
    const npm = { manager: "npm", prefix, packageRoot } as const;
    const bun = {
      manager: "bun",
      globalDirectory: prefix,
      packageRoot,
    } as const;
    const script = [
      process.execPath,
      join(packageRoot, "scripts", "rea.mjs"),
      "--version",
    ];
    const checks: readonly [
      NodeJS.Platform,
      UpdateInstallation,
      readonly string[],
    ][] = [
      ["win32", npm, [win32.join(prefix, "rea.cmd"), "--version"]],
      ["win32", bun, script],
      ["linux", npm, script],
    ];
    const install = vi
      .spyOn(UpdateCommandRunner.prototype, "runInstall")
      .mockResolvedValue(ok(""));
    const probe = vi
      .spyOn(UpdateCommandRunner.prototype, "runProbe")
      .mockResolvedValue(ok("7.1.0"));
    try {
      for (const [platform, selected, command] of checks) {
        const host = systemUpdateHost(undefined, undefined, {}, platform);
        try {
          expect(
            await host.installVersion(selected, "7.1.0", "structured"),
          ).toEqual(ok(undefined));
          expect(await host.installedVersion(selected)).toEqual(ok("7.1.0"));
          expect(probe.mock.lastCall?.[0]).toEqual(command);
        } finally {
          await host.close?.();
        }
      }
      expect(install).toHaveBeenCalledTimes(checks.length);
    } finally {
      probe.mockRestore();
      install.mockRestore();
    }
  });
});

it.skipIf(process.platform !== "win32")(
  "reads the upgraded version through the npm-generated Windows launcher",
  async () => {
    const root = await createTestTempDirectory("rea-update-");
    const prefix = join(root, "npm prefix");
    const fixture = join(root, "fixture");
    const bin = join(root, "bin");
    const name = PRODUCT_IDENTITY.packageName;
    const environment = {
      ...process.env,
      npm_config_cache: join(root, "cache"),
    };
    const commands = new UpdateCommandRunner();
    const host = systemUpdateHost(undefined, root, environment);
    try {
      await mkdir(fixture);
      await mkdir(bin);
      const installed = {
        manager: "npm",
        prefix,
        packageRoot: join(prefix, "node_modules", name),
      } as const;
      for (const version of ["1.0.0", "1.0.1"]) {
        await writeFile(
          join(fixture, "package.json"),
          JSON.stringify({ name, version, bin: { rea: "rea.mjs" } }),
        );
        await writeFile(
          join(fixture, "rea.mjs"),
          `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`,
        );
        const packed = await commands.runProbe(
          [
            "npm",
            "pack",
            "--workspaces=false",
            fixture,
            "--ignore-scripts",
            "--offline",
            "--pack-destination",
            bin,
          ],
          environment,
        );
        expect(packed).toEqual(ok(`${name}-${version}.tgz`));
        const upgraded = await commands.runInstall(
          [
            "npm",
            "install",
            "--global",
            "--workspaces=false",
            "--no-audit",
            "--no-fund",
            "--prefix",
            prefix,
            "--ignore-scripts",
            "--offline",
            join(bin, `${name}-${version}.tgz`),
          ],
          environment,
          "structured",
        );
        expect(upgraded).toMatchObject({ ok: true });
        await expect(host.installedVersion(installed)).resolves.toEqual(
          ok(version),
        );
      }
    } finally {
      await host.close?.();
      await commands.close();
    }
  },
  30_000,
);

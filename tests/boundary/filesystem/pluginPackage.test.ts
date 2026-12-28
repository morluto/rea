import { expect, it, vi } from "vitest";

import {
  packPluginPlatforms,
  pluginPackageMetadata,
  pluginPlatformPackages,
} from "../../../scripts/lib/plugin-package.mjs";

const fixture = () => ({
  manifest: {
    name: "rea-agents",
    version: "6.8.0",
    dependencies: { runtime: "1.0.0" },
    devDependencies: { builder: "1.0.0" },
    overrides: { builder: { nested: "2.0.0" } },
    scripts: {
      prepare: "node scripts/prepare.mjs",
      prepack: "node scripts/prepack.mjs",
      start: "node scripts/rea.mjs mcp",
    },
  },
  lock: {
    name: "rea-agents",
    version: "6.8.0",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "rea-agents",
        version: "6.8.0",
        dependencies: { runtime: "1.0.0" },
        devDependencies: { builder: "1.0.0" },
      },
      "node_modules/runtime": { version: "1.0.0", integrity: "source digest" },
      "node_modules/builder": { version: "1.0.0", dev: true },
      "node_modules/builder/node_modules/nested": {
        version: "2.0.0",
        dev: true,
      },
      "node_modules/optional": {
        version: "1.0.0",
        devOptional: true,
        optional: true,
      },
    },
  },
});

it("preserves locked runtime facts and optional dependencies without mutating source metadata", () => {
  const source = fixture();
  const before = structuredClone(source);
  const packed = pluginPackageMetadata(source.manifest, source.lock);
  expect(source).toEqual(before);
  // @ts-expect-error The projected manifest declares no prepare script.
  expect(packed.packageJson.scripts?.prepare).toBeUndefined();
  expect(packed.packageJson).toEqual({
    name: "rea-agents",
    version: "6.8.0",
    dependencies: { runtime: "1.0.0" },
    scripts: {
      prepack: "node scripts/prepack.mjs",
      start: "node scripts/rea.mjs mcp",
    },
    bundleDependencies: ["runtime"],
  });
  expect(packed.shrinkwrap.packages).toEqual({
    "": {
      name: "rea-agents",
      version: "6.8.0",
      dependencies: { runtime: "1.0.0" },
    },
    "node_modules/runtime": source.lock.packages["node_modules/runtime"],
    "node_modules/optional": source.lock.packages["node_modules/optional"],
  });
});

it("refuses to discard a security override when the package is also used at runtime", () => {
  const { manifest, lock } = fixture();
  lock.packages["node_modules/builder"].dev = false;
  expect(() => pluginPackageMetadata(manifest, lock)).toThrow(
    "runtime or unresolved override: builder",
  );
});

it("fails when an override cannot be attributed to the locked development tree", () => {
  const { manifest, lock } = fixture();
  delete (lock.packages as Record<string, unknown>)["node_modules/builder"];
  expect(() => pluginPackageMetadata(manifest, lock)).toThrow(
    "runtime or unresolved override: builder",
  );
});

it("keeps an exact runtime override in the published shrinkwrap", () => {
  const { manifest, lock } = fixture();
  const runtimeManifest = {
    ...manifest,
    optionalDependencies: { frida: "17.31.1" },
    overrides: { ...manifest.overrides, frida: { minimatch: "11.0.10" } },
  };
  const frida = {
    version: "17.31.1",
    optional: true,
    dependencies: { minimatch: "^10.0.1" },
  };
  const runtimeLock = {
    ...lock,
    packages: {
      ...lock.packages,
      "": {
        ...lock.packages[""],
        optionalDependencies: runtimeManifest.optionalDependencies,
      },
      "node_modules/frida": frida,
      "node_modules/minimatch": {
        version: "11.0.10",
        integrity: "locked archive digest",
        devOptional: true,
      },
    },
  };
  const packed = pluginPackageMetadata(runtimeManifest, runtimeLock);
  expect(packed.packageJson).not.toHaveProperty("overrides");
  expect(packed.packageJson.optionalDependencies).toEqual({ frida: "17.31.1" });
  expect(packed.shrinkwrap.packages["node_modules/frida"]).toEqual({
    ...frida,
    dependencies: { minimatch: "11.0.10" },
  });
  expect(frida.dependencies.minimatch).toBe("^10.0.1");
  expect(packed.shrinkwrap.packages["node_modules/minimatch"]).toEqual(
    runtimeLock.packages["node_modules/minimatch"],
  );

  runtimeLock.packages["node_modules/minimatch"].version = "10.2.5";
  expect(() => pluginPackageMetadata(runtimeManifest, runtimeLock)).toThrow(
    "runtime or unresolved override: frida",
  );
});

it("refuses a stale lock before producing a release artifact", () => {
  const { manifest, lock } = fixture();
  lock.packages[""].version = "6.7.0";
  expect(() => pluginPackageMetadata(manifest, lock)).toThrow(
    "matching v3 package lock",
  );
});

const xzBinary = (os: string, integrity: string): Record<string, unknown> => ({
  version: "2.0.0",
  integrity,
  os: [os],
  cpu: ["x64"],
  optional: true,
});

const platformLock = () => ({
  name: "rea-agents",
  version: "6.8.0",
  lockfileVersion: 3,
  packages: {
    "": { name: "rea-agents", version: "6.8.0" } as Record<string, unknown>,
    "node_modules/pty": {
      version: "1.0.0",
      optionalDependencies: { "pty-darwin-arm64": "1.0.0" },
    } as Record<string, unknown>,
    "node_modules/pty-darwin-arm64": {
      version: "1.0.0",
      integrity: "pty digest",
      os: ["darwin"],
      cpu: ["arm64"],
      optional: true,
    } as Record<string, unknown>,
    "node_modules/xz": {
      version: "2.0.0",
      optionalDependencies: {
        "xz-win32-x64": "2.0.0",
        "xz-linux-x64": "2.0.0",
        "xz-freebsd-x64": "2.0.0",
        "xz-wasm32": "2.0.0",
      },
    } as Record<string, unknown>,
    "node_modules/xz-win32-x64": xzBinary("win32", "win digest"),
    "node_modules/xz/node_modules/xz-linux-x64": xzBinary(
      "linux",
      "linux digest",
    ),
    "node_modules/xz-freebsd-x64": xzBinary("freebsd", "bsd digest"),
    "node_modules/xz-wasm32": {
      version: "2.0.0",
      integrity: "wasm digest",
      cpu: ["wasm32"],
      optional: true,
    } as Record<string, unknown>,
  },
});

it("bundles supported-host binaries of every runtime native dependency, not only the PTY", () => {
  expect(pluginPlatformPackages(platformLock())).toEqual([
    {
      name: "pty-darwin-arm64",
      path: "node_modules/pty-darwin-arm64",
      version: "1.0.0",
      integrity: "pty digest",
    },
    {
      name: "xz-win32-x64",
      path: "node_modules/xz-win32-x64",
      version: "2.0.0",
      integrity: "win digest",
    },
    {
      name: "xz-linux-x64",
      path: "node_modules/xz/node_modules/xz-linux-x64",
      version: "2.0.0",
      integrity: "linux digest",
    },
  ]);
});

it("packs missing platform versions once and matches every lock path by identity", async () => {
  const packages = pluginPlatformPackages(platformLock());
  const archives = packages.map(({ name, version, integrity }) => ({
    name,
    version,
    integrity,
    filename: `${name}-${version}.tgz`,
  }));
  const execNpm = vi.fn(async () => ({
    stdout: JSON.stringify(archives.toReversed()),
    stderr: "",
  }));
  const duplicate = {
    ...packages[0]!,
    path: `node_modules/other/${packages[0]!.path}`,
  };
  const missing = [...packages, duplicate];
  await expect(packPluginPlatforms([], "packs", { execNpm })).resolves.toEqual(
    [],
  );
  expect(execNpm).not.toHaveBeenCalled();
  await expect(
    packPluginPlatforms(missing, "packs", { execNpm }),
  ).resolves.toEqual(
    missing.map(({ name, path, version }) => ({
      path,
      filename: `${name}-${version}.tgz`,
    })),
  );
  expect(execNpm).toHaveBeenCalledExactlyOnceWith(
    [
      "pack",
      "--prefer-offline",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      "packs",
      ...packages.map(({ name, version }) => `${name}@${version}`),
    ],
    { cwd: "packs" },
  );
  await expect(
    packPluginPlatforms(
      [...packages, { ...duplicate, integrity: "different digest" }],
      "packs",
      { execNpm },
    ),
  ).rejects.toThrow("Plugin platform archive differs from the lock");
  for (const filename of [archives[0]!.filename, ""]) {
    archives[1]!.filename = filename;
    await expect(
      packPluginPlatforms(missing, "packs", { execNpm }),
    ).rejects.toThrow("one distinct archive");
  }
});

it("refreshes stale platform metadata once and still verifies the lock", async () => {
  const locked = pluginPlatformPackages(platformLock())[0]!;
  const exit = (text: string) =>
    Object.assign(new Error("npm pack failed"), {
      name: "VerifierCommandExitError",
      code: 1,
      snapshot: { stdout: { text } },
    });
  const stale = exit(JSON.stringify({ error: { code: "ETARGET" } }));
  const archive = { ...locked, filename: "platform.tgz", integrity: "wrong" };
  const execNpm = vi
    .fn(async () => ({
      stdout: JSON.stringify([archive]),
      stderr: "",
    }))
    .mockRejectedValueOnce(stale);
  const pack = () => packPluginPlatforms([locked], "packs", { execNpm });

  await expect(pack()).rejects.toThrow(
    "Plugin platform archive differs from the lock",
  );
  expect(execNpm).toHaveBeenCalledTimes(2);
  expect(execNpm).toHaveBeenLastCalledWith(
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      "packs",
      `${locked.name}@${locked.version}`,
    ],
    { cwd: "packs" },
  );
  for (const failure of [
    exit("ETARGET"),
    exit(JSON.stringify({ error: { code: "EINTEGRITY" } })),
    new Error("cleanup failed"),
  ]) {
    execNpm.mockClear().mockRejectedValueOnce(failure);
    await expect(pack()).rejects.toBe(failure);
    expect(execNpm).toHaveBeenCalledTimes(1);
  }
  execNpm.mockClear().mockRejectedValueOnce(stale).mockRejectedValueOnce(stale);
  await expect(pack()).rejects.toBe(stale);
  expect(execNpm).toHaveBeenCalledTimes(2);
});

it("refuses a supported-host binary the lock cannot pin", () => {
  const lock = platformLock();
  delete lock.packages["node_modules/xz-win32-x64"].integrity;
  expect(() => pluginPlatformPackages(lock)).toThrow(
    "Plugin platform dependency is not locked: xz-win32-x64",
  );
  delete (lock.packages as Record<string, unknown>)[
    "node_modules/xz-win32-x64"
  ];
  expect(() => pluginPlatformPackages(lock)).toThrow(
    "Plugin platform dependency is not locked: xz-win32-x64",
  );
});

it("covers the locked XZ decoder for macOS and Windows plugin hosts", async () => {
  const { readFile } = await import("node:fs/promises");
  const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  const names = pluginPlatformPackages(
    pluginPackageMetadata(manifest, lock).shrinkwrap,
  ).map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining([
      "@lydell/node-pty-darwin-arm64",
      "@lydell/node-pty-win32-x64",
      "@napi-rs/lzma-darwin-arm64",
      "@napi-rs/lzma-darwin-x64",
      "@napi-rs/lzma-linux-x64-gnu",
      "@napi-rs/lzma-win32-arm64-msvc",
      "@napi-rs/lzma-win32-x64-msvc",
    ]),
  );
  expect(names).not.toContain("@napi-rs/lzma-wasm32-wasi");
});

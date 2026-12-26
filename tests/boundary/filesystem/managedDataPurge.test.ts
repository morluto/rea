import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { execFileOutput } from "../../../src/process/ExecFileOutput.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { uninstallFileSystem } from "../../support/uninstallFileSystem.js";

const itOnPosix = it.skipIf(process.platform === "win32");

itOnPosix.each([
  { name: "cache", relative: false },
  { name: "state", relative: false },
  { name: "cache", relative: true },
  { name: "state", relative: true },
])(
  "finishes purging after $name removes the working directory (relative selection: $relative)",
  async ({ name, relative }) => {
    const home = await createTestTempDirectory("rea-managed-cache-cwd-");
    const cwd = join(home, ".rea", name);
    const cacheRoot = join(home, "cache");
    const cache = join(cacheRoot, "rea", "kuna");
    await mkdir(cwd, { recursive: true });
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "cached"), "owned cache");
    const callerCache = join(home, "caller-cache");
    await mkdir(callerCache);
    await writeFile(join(callerCache, "evidence"), "caller evidence");
    const selected = relative ? "../../caller-cache" : `${cache}/`;
    const moduleUrl = new URL(
      "../../../dist/application/Uninstall.js",
      import.meta.url,
    ).href;
    const result = await execFileOutput(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { systemUninstallHost } from ${JSON.stringify(moduleUrl)};
const [home, cwd, cacheRoot, selected] = process.argv.slice(1);
const host = systemUninstallHost(home, undefined, {
  XDG_CACHE_HOME: cacheRoot, REA_KUNA_CACHE_DIR: selected,
}, "linux");
// Reset Node's cwd cache after module loading, before the real removal.
process.chdir(cwd);
try { console.log(JSON.stringify(await host.purgeData())); }
finally { await host.close?.(); }`,
        home,
        cwd,
        cacheRoot,
        selected,
      ],
      { timeout: 10_000, maxBuffer: 64 * 1024, stopSignal: "SIGTERM" },
    );
    expect(JSON.parse(result.stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name, status: "removed" }),
        expect.objectContaining({ name: "kuna", status: "removed" }),
      ]),
    );
    await expect(lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(cache)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(callerCache, "evidence"), "utf8")).toBe(
      "caller evidence",
    );
    if (relative)
      expect(JSON.parse(result.stdout)).toContainEqual(
        expect.objectContaining({
          name: "kuna-custom-cache",
          status: "retained",
          detail: expect.stringContaining(selected),
        }),
      );
  },
);

it("purges the Windows cache and state while retaining the separate Kuna cache", async () => {
  const home = await createTestTempDirectory("rea-managed-windows-purge-");
  const cache = join(home, ".rea", "cache");
  const state = join(home, ".rea", "state");
  const custom = join(home, ".rea", "selected-kuna");
  for (const path of [cache, state, custom])
    await mkdir(path, { recursive: true });
  await writeFile(join(custom, "evidence"), "caller evidence");
  const host = systemUninstallHost(
    home,
    undefined,
    { REA_KUNA_CACHE_DIR: custom },
    "win32",
  );
  try {
    const result = await host.purgeData();
    expect(result).toHaveLength(2);
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "cache", status: "removed" }),
        expect.objectContaining({ name: "state", status: "removed" }),
      ]),
    );
    for (const path of [cache, state])
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(custom, "evidence"), "utf8")).toBe(
      "caller evidence",
    );
  } finally {
    await host.close?.();
  }
});

it.each(["darwin", "linux"] as const)(
  "purges producer-owned default cache namespaces on %s and preserves their siblings",
  async (platform) => {
    const home = await createTestTempDirectory("rea-managed-cache-purge-");
    const cache = join(
      home,
      platform === "darwin" ? "Library/Caches" : "xdg-cache",
    );
    const directories = [
      join(home, ".rea", "cache"),
      join(home, ".rea", "state"),
      join(cache, "rea", "kuna"),
      ...(platform === "linux" ? [join(cache, "rea", "hopper-releases")] : []),
    ];
    for (const directory of directories) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "cached"), "REA cache");
    }
    const sibling = join(cache, "rea", "caller-evidence");
    await mkdir(sibling);
    await writeFile(join(sibling, "retained"), "caller evidence");
    const host = systemUninstallHost(
      home,
      undefined,
      { XDG_CACHE_HOME: cache },
      platform,
    );
    try {
      const result = await host.purgeData();
      expect(result.filter(({ status }) => status === "removed")).toHaveLength(
        directories.length,
      );
      for (const directory of directories)
        await expect(readFile(join(directory, "cached"))).rejects.toMatchObject(
          { code: "ENOENT" },
        );
      expect(await readFile(join(sibling, "retained"), "utf8")).toBe(
        "caller evidence",
      );
      expect(
        (await host.purgeData()).every(({ status }) => status === "skipped"),
      ).toBe(true);
    } finally {
      await host.close?.();
    }
  },
);

itOnPosix("retains custom caches and refuses a linked namespace", async () => {
  const home = await createTestTempDirectory("rea-managed-cache-link-");
  const custom = join(home, "caller-data");
  await mkdir(custom);
  await writeFile(join(custom, "evidence"), "retained");
  const cache = join(home, "cache");
  await mkdir(cache);
  await symlink(custom, join(cache, "rea"), "dir");
  const host = systemUninstallHost(
    home,
    undefined,
    {
      XDG_CACHE_HOME: cache,
      REA_KUNA_CACHE_DIR: custom,
    },
    "linux",
  );
  try {
    expect(await host.purgeData()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "kuna-custom-cache",
          status: "retained",
        }),
        expect.objectContaining({ name: "kuna", status: "retained" }),
        expect.objectContaining({
          name: "hopper-releases",
          status: "retained",
        }),
      ]),
    );
    expect(await readFile(join(custom, "evidence"), "utf8")).toBe("retained");
  } finally {
    await host.close?.();
  }
});

itOnPosix.each([
  {
    label: "trailing separator",
    spelling: (cache: string) => `${cache}/`,
  },
  {
    label: "dot segment",
    spelling: (cache: string) => `${cache}/.`,
  },
  {
    label: "duplicate separator",
    spelling: (cache: string) =>
      `${cache.slice(0, cache.lastIndexOf("kuna"))}/${"kuna"}`,
  },
])(
  "purges a default Kuna cache selected with a $label",
  async ({ spelling }) => {
    const home = await createTestTempDirectory("rea-managed-cache-spelling-");
    const root = join(home, "Library/Caches");
    const cache = join(root, "rea", "kuna");
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "cached"), "REA cache");
    const host = systemUninstallHost(
      home,
      undefined,
      {
        REA_KUNA_CACHE_DIR: spelling(cache),
      },
      "darwin",
    );
    try {
      const result = await host.purgeData();
      expect(result).not.toContainEqual(
        expect.objectContaining({ name: "kuna-custom-cache" }),
      );
      expect(result).toContainEqual(
        expect.objectContaining({ name: "kuna", status: "removed" }),
      );
      await expect(readFile(join(cache, "cached"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await host.close?.();
    }
  },
);

it.each([
  ["linux", ".cache/rea/ghidra-bridge"],
  ["darwin", "Library/Caches/rea/ghidra-bridge"],
] as const)(
  "purges the compiled Ghidra bridge on %s",
  async (platform, path) => {
    const home = await createTestTempDirectory("rea-managed-ghidra-bridge-");
    const cache = join(home, path);
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "entry.json.gz"), "compiled");
    const host = systemUninstallHost(home, undefined, {}, platform);
    try {
      expect(await host.purgeData()).toContainEqual(
        expect.objectContaining({ name: "ghidra-bridge", status: "removed" }),
      );
      await expect(lstat(cache)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await host.close?.();
    }
  },
);

it("purges the Darwin ownership-helper cache with the default Kuna namespace", async () => {
  const home = await createTestTempDirectory("rea-managed-helper-cache-");
  const helper = join(home, "Library/Caches/rea/process-helper");
  await mkdir(join(helper, "a".repeat(64)), { recursive: true });
  await writeFile(join(helper, "a".repeat(64), "reader"), "REA helper");
  const host = systemUninstallHost(home, undefined, {}, "darwin");
  try {
    expect(await host.purgeData()).toContainEqual(
      expect.objectContaining({ name: "process-helper", status: "removed" }),
    );
    await expect(lstat(helper)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await host.close?.();
  }
});

it("reports the Hopper producer's invalid cache selection rather than silently falling back", async () => {
  const home = await createTestTempDirectory("rea-managed-cache-invalid-");
  const fallback = join(home, ".cache", "rea", "hopper-releases");
  await mkdir(fallback, { recursive: true });
  await writeFile(join(fallback, "release"), "retained");
  const host = systemUninstallHost(
    home,
    undefined,
    { XDG_CACHE_HOME: "relative" },
    "linux",
  );
  try {
    expect(await host.purgeData()).toContainEqual(
      expect.objectContaining({
        name: "hopper-releases",
        status: "failed",
        detail: expect.stringContaining("absolute"),
      }),
    );
    expect(await readFile(join(fallback, "release"), "utf8")).toBe("retained");
  } finally {
    await host.close?.();
  }
});

itOnPosix(
  "retains a Kuna cache reached through symlink parent traversal",
  async () => {
    const home = await createTestTempDirectory("rea-managed-cache-parent-");
    const root = join(home, "cache");
    const cache = join(root, "rea", "kuna");
    const external = join(home, "external");
    await mkdir(cache, { recursive: true });
    await mkdir(join(external, "subdir"), { recursive: true });
    await mkdir(join(external, "kuna"));
    await writeFile(join(cache, "cached"), "owned cache");
    await writeFile(join(external, "kuna", "evidence"), "caller evidence");
    await symlink(join(external, "subdir"), join(root, "rea", "alias"), "dir");
    const custom = `${root}/rea/alias/../kuna`;
    const host = systemUninstallHost(
      home,
      undefined,
      { XDG_CACHE_HOME: root, REA_KUNA_CACHE_DIR: custom },
      "linux",
    );
    try {
      const result = await host.purgeData();
      expect(result).toContainEqual(
        expect.objectContaining({
          name: "kuna-custom-cache",
          status: "retained",
        }),
      );
      expect(result).toContainEqual(
        expect.objectContaining({ name: "kuna", status: "removed" }),
      );
      expect(await readFile(join(external, "kuna", "evidence"), "utf8")).toBe(
        "caller evidence",
      );
      await expect(readFile(join(cache, "cached"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await host.close?.();
    }
  },
);

interface NestedSelection {
  readonly label: string;
  readonly namespace: "kuna" | "cache";
  readonly prepare: (home: string) => Promise<{
    readonly cacheHome: string;
    readonly custom: string;
    readonly evidence: string;
  }>;
}

const withEvidence = async (directory: string): Promise<string> => {
  await mkdir(directory, { recursive: true });
  const evidence = join(directory, "evidence");
  await writeFile(evidence, "caller evidence");
  return evidence;
};

const nestedSelections: readonly NestedSelection[] = [
  {
    label: "inside the default Kuna cache",
    namespace: "kuna",
    prepare: async (home) => {
      const cacheHome = join(home, "xdg-cache");
      const custom = join(cacheHome, "rea", "kuna", "selected");
      return { cacheHome, custom, evidence: await withEvidence(custom) };
    },
  },
  {
    label: "inside ~/.rea/cache",
    namespace: "cache",
    prepare: async (home) => {
      const custom = join(home, ".rea", "cache", "selected");
      return {
        cacheHome: join(home, "xdg-cache"),
        custom,
        evidence: await withEvidence(custom),
      };
    },
  },
  {
    label: "equal to ~/.rea/cache",
    namespace: "cache",
    prepare: async (home) => {
      const custom = join(home, ".rea", "cache");
      return {
        cacheHome: join(home, "xdg-cache"),
        custom,
        evidence: await withEvidence(custom),
      };
    },
  },
  {
    label: "with parent traversal in the cache home",
    namespace: "kuna",
    prepare: async (home) => {
      const cacheHome = join(home, "xdg-cache");
      const custom = join(cacheHome, "rea", "kuna", "selected");
      return {
        cacheHome: `${cacheHome}/../xdg-cache`,
        custom,
        evidence: await withEvidence(custom),
      };
    },
  },
  {
    label: "reached through a symbolic link and parent traversal",
    namespace: "cache",
    prepare: async (home) => {
      const inner = join(home, ".rea", "cache", "inner");
      await mkdir(inner, { recursive: true });
      await mkdir(join(home, "outside"), { recursive: true });
      await symlink(inner, join(home, "outside", "alias"), "dir");
      const evidence = await withEvidence(
        join(home, ".rea", "cache", "selected"),
      );
      return {
        cacheHome: join(home, "xdg-cache"),
        custom: `${home}/outside/alias/../selected`,
        evidence,
      };
    },
  },
];

itOnPosix.for(nestedSelections)(
  "keeps the namespace whole when a caller-selected Kuna cache is $label",
  async ({ namespace, prepare }) => {
    const home = await createTestTempDirectory("rea-managed-cache-nested-");
    const { cacheHome, custom, evidence } = await prepare(home);
    const host = systemUninstallHost(
      home,
      undefined,
      { XDG_CACHE_HOME: cacheHome, REA_KUNA_CACHE_DIR: custom },
      "linux",
    );
    try {
      expect(await host.purgeData()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "kuna-custom-cache",
            status: "retained",
          }),
          expect.objectContaining({ name: namespace, status: "retained" }),
        ]),
      );
      expect(await readFile(evidence, "utf8")).toBe("caller evidence");
    } finally {
      await host.close?.();
    }
  },
);

itOnPosix(
  "keeps managed data when the selected cache lookup rejects without a reason",
  async () => {
    const home = await createTestTempDirectory("rea-managed-cache-unreported-");
    const evidence = await withEvidence(join(home, ".rea", "cache"));
    const custom = join(home, "caller-cache");
    const host = systemUninstallHost(
      home,
      {
        ...uninstallFileSystem,
        realpath: (path) =>
          path === custom ? Promise.reject(undefined) : realpath(path),
      },
      { REA_KUNA_CACHE_DIR: custom },
      "linux",
    );
    try {
      expect(await host.purgeData()).toContainEqual(
        expect.objectContaining({
          name: "cache",
          status: "retained",
          detail: expect.stringContaining("could not establish"),
        }),
      );
      expect(await readFile(evidence, "utf8")).toBe("caller evidence");
    } finally {
      await host.close?.();
    }
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps the namespaces whole when the selection's location cannot be established",
  async () => {
    const home = await createTestTempDirectory("rea-managed-cache-unknown-");
    const outside = join(home, "outside");
    await mkdir(join(home, ".rea", "state"), { recursive: true });
    const evidence = await withEvidence(
      join(home, ".rea", "cache", "selected"),
    );
    await mkdir(outside);
    await symlink(join(home, ".rea", "cache"), join(outside, "alias"), "dir");
    const unrelated = await withEvidence(join(home, "unrelated"));
    const host = systemUninstallHost(
      home,
      undefined,
      {
        XDG_CACHE_HOME: join(home, "xdg-cache"),
        REA_KUNA_CACHE_DIR: `${outside}/alias/../cache/selected`,
      },
      "linux",
    );
    await chmod(outside, 0o000);
    try {
      expect(await host.purgeData()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "kuna-custom-cache",
            status: "retained",
          }),
          expect.objectContaining({ name: "cache", status: "retained" }),
        ]),
      );
      expect(await readFile(evidence, "utf8")).toBe("caller evidence");
      expect(await readFile(unrelated, "utf8")).toBe("caller evidence");
    } finally {
      await chmod(outside, 0o755);
      await host.close?.();
    }
  },
);

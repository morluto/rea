import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { z } from "zod";
import { ghidraBridgeBundleCacheDirectory } from "../filesystem/cacheDirectory.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  privatelyOwned,
  realAncestors,
  trustedCacheDirectory,
  withoutAclWriteGrants,
} from "../process/PrivateCacheDirectory.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import {
  readGhidraProfileArtifact,
  writeGhidraProfileArtifact,
} from "./GhidraFileArtifacts.js";

const CACHE_FORMAT = 1;
const ENTRY_SUFFIX = ".json.gz";
const RETAINED_ENTRIES = 8;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const BUNDLE_MANIFEST = "META-INF/MANIFEST.MF";

const entrySchema = z.strictObject({
  format: z.literal(CACHE_FORMAT),
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  settings: z.string().regex(/^(?!\.{1,2}$)[^/\0]+$/u),
  bundle: z.string().regex(/^[a-f0-9]{1,8}$/u),
  files: z
    .array(
      z.strictObject({
        path: z.union([
          z.literal(BUNDLE_MANIFEST),
          z.string().regex(/^[\w$]+\.class$/u),
        ]),
        content: z.base64(),
      }),
    )
    .min(1),
});
type BundleEntry = z.infer<typeof entrySchema>;

export interface GhidraBridgeBundleInput {
  readonly installRoot: string;
  readonly javaHome: string;
  readonly bridgeDirectory: string;
  readonly configRoot: string;
  readonly configurationDirectoryName: string;
}

const bridgeSources = async (directory: string): Promise<string[]> =>
  (await readdir(directory)).filter((name) => name.endsWith(".java")).sort();

const childDirectories = async (directory: string): Promise<string[]> =>
  (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(directory, entry.name));

const fileStamp = async (path: string) => {
  const { size, mtimeMs } = await stat(path);
  return { path, size, mtime_ms: mtimeMs };
};

const installedJars = async (installRoot: string) => {
  const groups = await childDirectories(join(installRoot, "Ghidra"));
  const modules = (await Promise.all(groups.map(childDirectories))).flat();
  const jars = await Promise.all(
    modules.map(async (module) => {
      const library = join(module, "lib");
      const names = await readdir(library).catch((): string[] => []);
      return names
        .filter((name) => name.endsWith(".jar"))
        .map((name) => join(library, name));
    }),
  );
  return Promise.all(jars.flat().sort().map(fileStamp));
};

const bundleKey = async (
  input: GhidraBridgeBundleInput,
): Promise<string | undefined> => {
  const [installRoot, javaHome, sources] = await Promise.all([
    realpath(input.installRoot),
    realpath(input.javaHome),
    bridgeSources(input.bridgeDirectory),
  ]);
  const jars = await installedJars(installRoot);
  if (jars.length === 0 || sources.length === 0) return undefined;
  const [properties, release, modules, digests] = await Promise.all([
    readFile(join(installRoot, "Ghidra", "application.properties")),
    readFile(join(javaHome, "release")),
    fileStamp(join(javaHome, "lib", "modules")),
    Promise.all(
      sources.map(async (name) => [
        name,
        sha256Hex(await readFile(join(input.bridgeDirectory, name))),
      ]),
    ),
  ]);
  return sha256Hex(
    JSON.stringify({
      format: CACHE_FORMAT,
      bridge_directory: input.bridgeDirectory,
      sources: digests,
      install_root: installRoot,
      application: sha256Hex(properties),
      jars,
      java_home: javaHome,
      java_release: sha256Hex(release),
      java_modules: modules,
      architecture: HOST_PLATFORM.architecture,
    }),
  );
};

const bundlesRoot = (
  input: GhidraBridgeBundleInput,
  settings: string,
): string =>
  join(
    input.configRoot,
    settings,
    input.configurationDirectoryName,
    "osgi",
    "compiled-bundles",
  );

const compiledDirectories = async (input: GhidraBridgeBundleInput) => {
  const found = await Promise.all(
    (await readdir(input.configRoot)).map(async (settings) => {
      const root = bundlesRoot(input, settings);
      const bundles = await readdir(root).catch((): string[] => []);
      return bundles.map((bundle) => ({
        settings,
        bundle,
        directory: join(root, bundle),
      }));
    }),
  );
  return found.flat();
};

const compiledBundle = async (
  input: GhidraBridgeBundleInput,
  key: string,
): Promise<BundleEntry | undefined> => {
  const sources = await bridgeSources(input.bridgeDirectory);
  const required = sources.map((name) => name.replace(/\.java$/u, ".class"));
  for (const { settings, bundle, directory } of await compiledDirectories(
    input,
  )) {
    const names = await readdir(directory);
    if (!required.every((name) => names.includes(name))) continue;
    const paths = [
      ...names.filter((name) => name.endsWith(".class")).sort(),
      BUNDLE_MANIFEST,
    ];
    return entrySchema.parse({
      format: CACHE_FORMAT,
      key,
      settings,
      bundle,
      files: await Promise.all(
        paths.map(async (path) => ({
          path,
          content: await readFile(join(directory, path), "base64"),
        })),
      ),
    });
  }
  return undefined;
};

const restoreBundle = async (
  input: GhidraBridgeBundleInput,
  entry: BundleEntry,
): Promise<void> => {
  const root = bundlesRoot(input, entry.settings);
  const staging = join(dirname(root), "rea-restored-bundles");
  const directory = join(staging, entry.bundle);
  await mkdir(join(directory, "META-INF"), { recursive: true, mode: 0o700 });
  await Promise.all(
    entry.files.map((file) =>
      writeFile(
        join(directory, file.path),
        Buffer.from(file.content, "base64"),
        { mode: 0o600, flag: "wx" },
      ),
    ),
  );
  await rename(staging, root);
};

const removeOldEntries = async (root: string): Promise<void> => {
  const entries = await Promise.all(
    (await readdir(root)).map(async (name) => {
      const path = join(root, name);
      return { path, modified: (await lstat(path)).mtimeMs };
    }),
  );
  entries.sort((left, right) => right.modified - left.modified);
  await Promise.all(
    entries
      .slice(RETAINED_ENTRIES)
      .map(({ path }) => rm(path, { force: true })),
  );
};

export class GhidraBridgeBundleCache {
  constructor(private readonly environment: Readonly<NodeJS.ProcessEnv>) {}

  async restore(
    input: GhidraBridgeBundleInput,
    resources: ArtifactResourceScope,
    signal?: AbortSignal,
  ): Promise<((signal: AbortSignal) => Promise<void>) | undefined> {
    const uid = process.getuid?.();
    if (uid === undefined) return undefined;
    try {
      const directory = ghidraBridgeBundleCacheDirectory(
        this.environment,
        HOST_PLATFORM.platform,
      );
      if (!isAbsolute(directory)) return undefined;
      const root = await trustedCacheDirectory(directory, uid);
      const key = root === undefined ? undefined : await bundleKey(input);
      if (root === undefined || key === undefined) return undefined;
      const path = join(root, `${key}${ENTRY_SUFFIX}`);
      const entry = await this.#read(path, uid, resources, signal);
      if (entry?.key !== key)
        return (publishing) =>
          this.#publish(
            input,
            { directory, uid, root, key, path },
            resources,
            publishing,
          );
      await restoreBundle(input, entry);
      const now = new Date();
      await utimes(path, now, now);
    } catch {
      return undefined;
    }
    return undefined;
  }

  async #read(
    path: string,
    uid: number,
    resources: ArtifactResourceScope,
    signal: AbortSignal | undefined,
  ): Promise<BundleEntry | undefined> {
    try {
      if (
        !privatelyOwned(await lstat(path), uid) ||
        !(await withoutAclWriteGrants(
          realAncestors(path),
          this.environment,
          signal,
        ))
      )
        return undefined;
      const packed = await readGhidraProfileArtifact(
        path,
        MAX_ENTRY_BYTES,
        resources,
        signal,
        (bytes) => bytes,
      );
      const decoded = await promisify(gunzip)(packed, {
        maxOutputLength: MAX_DECODED_BYTES,
      });
      return entrySchema.parse(JSON.parse(decoded.toString("utf8")));
    } catch {
      return undefined;
    }
  }

  async #publish(
    input: GhidraBridgeBundleInput,
    target: {
      readonly directory: string;
      readonly uid: number;
      readonly root: string;
      readonly key: string;
      readonly path: string;
    },
    resources: ArtifactResourceScope,
    signal: AbortSignal,
  ): Promise<void> {
    const staged = join(target.root, `.publish-${randomUUID()}`);
    try {
      signal.throwIfAborted();
      const entry = await compiledBundle(input, target.key);
      signal.throwIfAborted();
      if (entry === undefined || (await bundleKey(input)) !== target.key)
        return;
      signal.throwIfAborted();
      const packed = await promisify(gzip)(JSON.stringify(entry));
      if (packed.byteLength > MAX_ENTRY_BYTES) return;
      if (
        (await trustedCacheDirectory(target.directory, target.uid)) !==
          target.root ||
        !(await withoutAclWriteGrants(
          realAncestors(target.root),
          this.environment,
          signal,
        ))
      )
        return;
      try {
        await writeGhidraProfileArtifact(staged, packed, resources, signal);
        signal.throwIfAborted();
        await rename(staged, target.path);
      } finally {
        await rm(staged, { force: true });
      }
      await removeOldEntries(target.root);
    } catch {
      return;
    }
  }
}

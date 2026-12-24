import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { constants, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import { safeParseJson } from "../domain/safeJson.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { withOwnedRegularFile } from "../filesystem/OwnedRegularFile.js";
import { readStableFileBytes } from "../filesystem/readStableFileBytes.js";
import { execFileOutput } from "./ExecFileOutput.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";

const CACHE_FORMAT = 2;
const HELPER_NAME = "reader";
const MANIFEST_NAME = "manifest.json";
const MAX_MANIFEST_BYTES = 4096;
const MAX_HELPER_BYTES = 16 * 1024 * 1024;
const TOOLCHAIN_LOOKUP_TIMEOUT_MS = 15_000;

const manifestSchema = z.strictObject({
  format: z.literal(CACHE_FORMAT),
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  size: z.int().positive(),
});

const STICKY = 0o1000;

export const defaultDarwinHelperCacheDirectory = (home: string): string =>
  appendCallerPath(home, "Library/Caches/rea/process-helper", "darwin");

export const darwinHelperCacheDirectory = (selection: {
  readonly home: string | undefined;
  readonly compilerSelected: boolean;
  readonly moduleCachePath: string | undefined;
}): string | undefined =>
  selection.compilerSelected ||
  (selection.moduleCachePath ?? "") !== "" ||
  selection.home === undefined ||
  !isAbsolute(selection.home)
    ? undefined
    : defaultDarwinHelperCacheDirectory(selection.home);

const privatelyOwned = (stats: Stats, uid: number): boolean =>
  stats.uid === uid && (stats.mode & 0o022) === 0;

const ancestorsTrusted = async (
  path: string,
  uid: number,
): Promise<boolean> => {
  for (let current = path; ; current = dirname(current)) {
    const stats = await lstat(current);
    if (!stats.isDirectory() || (stats.uid !== uid && stats.uid !== 0))
      return false;
    if (
      (stats.mode & 0o022) !== 0 &&
      !(stats.uid === 0 && (stats.mode & STICKY) !== 0)
    )
      return false;
    if (dirname(current) === current) return true;
  }
};

const realAncestors = (path: string): string[] => {
  const paths = [path];
  for (let current = path; dirname(current) !== current;) {
    current = dirname(current);
    paths.push(current);
  }
  return paths;
};

const ACL_WRITE_RIGHTS: ReadonlySet<string> = new Set([
  "write",
  "append",
  "writeattr",
  "writeextattr",
  "writesecurity",
  "chown",
  "delete",
  "add_file",
  "add_subdirectory",
  "delete_child",
]);

export const aclListingGrantsWrite = (listing: string): boolean =>
  listing.split("\n").some((line) => {
    const entry =
      /^\s*\d+:\s+\S+\s+(?:inherited\s+)?(allow|deny)\s+(\S+)/u.exec(line);
    return (
      entry?.[1] === "allow" &&
      (entry[2] ?? "").split(",").some((right) => ACL_WRITE_RIGHTS.has(right))
    );
  });

const fileIdentity = async (path: string) => {
  const real = await realpath(path);
  const facts = await stat(real);
  return { path: real, size: facts.size, mtime_ms: facts.mtimeMs };
};

export type DarwinHelperLookup =
  | { readonly kind: "hit"; readonly executable: string }
  | { readonly kind: "miss"; readonly key: string }
  | { readonly kind: "unavailable" };

const settleAll = async <Values extends readonly unknown[]>(pending: {
  readonly [Index in keyof Values]: Promise<Values[Index]>;
}): Promise<Values> => {
  const result = Promise.all(pending) as Promise<Values>;
  await Promise.allSettled([result, ...pending]);
  return result;
};

interface DarwinToolchainSelection {
  readonly xcrun: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
}

export const darwinToolchainPath = async (
  options: DarwinToolchainSelection,
  arguments_: readonly string[],
  signal?: AbortSignal,
): Promise<string> => {
  const { stdout } = await execFileOutput(options.xcrun, arguments_, {
    env: options.environment,
    timeout: TOOLCHAIN_LOOKUP_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    stopSignal: "SIGTERM",
    ...(signal === undefined ? {} : { signal }),
  });
  const path = stdout.trim();
  if (!isAbsolute(path))
    throw new Error(`xcrun ${arguments_.join(" ")} returned no path`);
  return path;
};

export const resolveDarwinToolchain = async (
  options: DarwinToolchainSelection,
  signal?: AbortSignal,
) => {
  const [compilerPath, sdkPath] = await settleAll<[string, string]>([
    darwinToolchainPath(options, ["--find", "swiftc"], signal),
    darwinToolchainPath(options, ["--show-sdk-path"], signal),
  ]);
  return { compilerPath, sdkPath };
};

export const createDarwinHelperCache = (options: {
  readonly directory: string;
  readonly sources: readonly string[];
  readonly xcrun: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
}) => {
  const uid = process.getuid?.();
  const retained = new Map<string | OwnedFileHandle, () => Promise<void>>();
  let cleanupRelease: AnalysisCleanupRelease | undefined;
  let key: Promise<string> | undefined;

  const computeKey = async (signal: AbortSignal | undefined) => {
    const [sources, { compilerPath, sdkPath }] = await settleAll<
      [string[], Awaited<ReturnType<typeof resolveDarwinToolchain>>]
    >([
      Promise.all(
        options.sources.map(async (source) =>
          sha256Hex(await readFile(source)),
        ),
      ),
      resolveDarwinToolchain(options, signal),
    ]);
    const [compiler, sdk] = await settleAll<
      [
        Awaited<ReturnType<typeof fileIdentity>>,
        Awaited<ReturnType<typeof fileIdentity>>,
      ]
    >([
      fileIdentity(compilerPath),
      fileIdentity(join(sdkPath, "SDKSettings.json")),
    ]);
    return sha256Hex(
      JSON.stringify({
        format: CACHE_FORMAT,
        sources,
        compiler,
        sdk,
        architecture: HOST_PLATFORM.architecture,
        os_release: release(),
      }),
    );
  };

  const cacheKey = (signal: AbortSignal | undefined): Promise<string> => {
    if (key !== undefined) return key;
    const pending = computeKey(signal);
    key = pending;
    pending.catch(() => {
      if (key === pending) key = undefined;
    });
    return pending;
  };

  const withoutAclWriteGrants = async (
    paths: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    if (HOST_PLATFORM.platform !== "darwin") return true;
    const { stdout } = await execFileOutput(
      "/bin/ls",
      ["-lde", "--", ...paths],
      {
        env: options.environment,
        timeout: TOOLCHAIN_LOOKUP_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        stopSignal: "SIGTERM",
        ...(signal === undefined ? {} : { signal }),
      },
    );
    return !aclListingGrantsWrite(stdout);
  };

  const trustedRoot = async (owner: number): Promise<string | undefined> => {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const named = await lstat(options.directory);
    if (!named.isDirectory() || !privatelyOwned(named, owner)) return undefined;
    const root = await realpath(options.directory);
    return (await ancestorsTrusted(root, owner)) ? root : undefined;
  };

  const retainClose = (owner: OwnedFileHandle): void => {
    retained.set(owner, () => owner.close());
  };

  const readEntryFile = (
    path: string,
    owner: number,
    maximumBytes: number,
    executable: boolean,
  ): Promise<Buffer | undefined> =>
    withOwnedRegularFile(
      path,
      { symlinks: "reject", retainFailedClose: retainClose },
      async ({ handle, initial }) =>
        !privatelyOwned(initial, owner) ||
        (executable && (initial.mode & 0o100) === 0) ||
        initial.size === 0 ||
        initial.size > maximumBytes
          ? undefined
          : readStableFileBytes(handle, path, maximumBytes, {
              symlinks: "reject",
            }),
    ).catch(() => undefined);

  const verifiedHelper = async (
    entry: string,
    entryKey: string,
    owner: number,
  ): Promise<string | undefined> => {
    const manifestBytes = await readEntryFile(
      join(entry, MANIFEST_NAME),
      owner,
      MAX_MANIFEST_BYTES,
      false,
    );
    const decoded =
      manifestBytes === undefined
        ? undefined
        : safeParseJson(manifestBytes.toString("utf8"));
    const manifest =
      decoded?.ok === true
        ? manifestSchema.safeParse(decoded.value)
        : undefined;
    if (manifest?.success !== true || manifest.data.key !== entryKey)
      return undefined;
    const executable = join(entry, HELPER_NAME);
    const helper = await readEntryFile(
      executable,
      owner,
      MAX_HELPER_BYTES,
      true,
    );
    return helper !== undefined &&
      helper.byteLength === manifest.data.size &&
      sha256Hex(helper) === manifest.data.sha256
      ? executable
      : undefined;
  };

  const lookup = async (signal?: AbortSignal): Promise<DarwinHelperLookup> => {
    if (uid === undefined) return { kind: "unavailable" };
    try {
      const root = await trustedRoot(uid);
      if (root === undefined) return { kind: "unavailable" };
      const entryKey = await cacheKey(signal);
      const entry = join(root, entryKey);
      let entryStats: Stats;
      try {
        entryStats = await lstat(entry);
      } catch (cause: unknown) {
        if (systemCodeFromError(cause) === "ENOENT")
          return { kind: "miss", key: entryKey };
        throw cause;
      }
      if (!entryStats.isDirectory() || !privatelyOwned(entryStats, uid))
        return { kind: "unavailable" };
      const executable = await verifiedHelper(entry, entryKey, uid);
      if (
        executable === undefined ||
        !(await withoutAclWriteGrants(
          [
            ...realAncestors(root),
            entry,
            executable,
            join(entry, MANIFEST_NAME),
          ],
          signal,
        ))
      )
        return { kind: "unavailable" };
      return { kind: "hit", executable };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const removeStaging = async (path: string): Promise<void> => {
    const remove = () => rm(path, { recursive: true, force: true });
    await remove().catch(() => {
      retained.set(path, remove);
    });
  };

  const publish = async (
    entryKey: string,
    compiled: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (uid === undefined) return undefined;
    let staging: string | undefined;
    try {
      const root = await trustedRoot(uid);
      if (
        root === undefined ||
        !(await withoutAclWriteGrants(realAncestors(root), signal))
      )
        return undefined;
      staging = await mkdtemp(join(root, ".publish-"));
      const copied = join(staging, HELPER_NAME);
      await copyFile(compiled, copied, constants.COPYFILE_EXCL);
      await chmod(copied, 0o700);
      const helper = await readEntryFile(copied, uid, MAX_HELPER_BYTES, true);
      if (helper === undefined) return undefined;
      await writeFile(
        join(staging, MANIFEST_NAME),
        JSON.stringify({
          format: CACHE_FORMAT,
          key: entryKey,
          sha256: sha256Hex(helper),
          size: helper.byteLength,
        }),
        { mode: 0o600, flag: "wx" },
      );
      const entry = join(root, entryKey);
      try {
        await rename(staging, entry);
        staging = undefined;
        return join(entry, HELPER_NAME);
      } catch {
        const winner = await lookup(signal);
        return winner.kind === "hit" ? winner.executable : undefined;
      }
    } catch {
      return undefined;
    } finally {
      if (staging !== undefined) await removeStaging(staging);
    }
  };

  const close = async (): Promise<void> => {
    const failed: string[] = [];
    const causes: unknown[] = [];
    for (const [resource, cleanup] of retained) {
      try {
        await cleanup();
        retained.delete(resource);
      } catch (cause: unknown) {
        failed.push(
          typeof resource === "string"
            ? resource
            : `file handle ${String(resource.handle.fd)}`,
        );
        causes.push(cause);
      }
    }
    if (failed.length > 0) {
      const failure = new ProviderCleanupError(
        "process-ownership",
        failed,
        {
          reason:
            "Darwin ownership-helper cache resources remain owned until cleanup succeeds.",
        },
        {
          cause: new AggregateError(
            causes,
            "Darwin helper cache cleanup failed",
          ),
          operation: "prepare_owned_process",
        },
      );
      throw (cleanupRelease ??= new AnalysisCleanupRelease()).bind(failure);
    }
    cleanupRelease?.confirm();
    cleanupRelease = undefined;
  };

  return { lookup, publish, close };
};

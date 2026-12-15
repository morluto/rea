import { createHash } from "node:crypto";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
  withArtifactRegularFile,
  withArtifactFileHandle,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  ArtifactResourceScope,
  ArtifactReaderFailure,
  readArtifactFileChunks,
} from "../resources/index.js";
import {
  NonRegularFileReadError,
  RegularFileChangedError,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";

import type { UniversalMachOSlice } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  AnalysisArtifactChangedError,
  AnalysisAccessDeniedError,
} from "../domain/analysisErrorCore.js";
import {
  WindowsSnapshotCancelledError,
  windowsPrivateRuntime,
} from "../windows/WindowsPrivateRuntime.js";
import {
  companionCancelled,
  companionCleanupFailure,
  companionDwarfPath,
  selectCompanionDwarfRange,
} from "./GhidraCompanionDsym.js";

/** Immutable target copy admitted to one ephemeral Ghidra import. */
export interface GhidraTargetSnapshot {
  readonly path: string;
  /** Digest of the imported bytes: the selected slice for a thinned universal Mach-O. */
  readonly sha256: string;
  /** Digest of the selected slice when the snapshot keeps its container. */
  readonly sourceSha256?: string;
  /** Digest of the staged sibling companion, or null when none staged. */
  readonly companionDsymSha256: string | null;
  readonly admission?: JsonValue;
}

/**
 * Copy one target and require its bytes to match the parsed target identity.
 * A universal Mach-O is thinned to the admitted slice so Ghidra imports the
 * architecture admission selected, unless the caller keeps the container; the
 * whole-source digest anchors the copy.
 */
export const createGhidraTargetSnapshot = async (
  sourcePath: string,
  runtimeRoot: string,
  expectedSha256: string,
  options: {
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
    readonly resourceScope?: ArtifactResourceScope;
    readonly slice?: UniversalMachOSlice;
    /** Copy the whole container and only digest the slice. */
    readonly keepContainer?: boolean;
    /**
     * Skip the sibling dSYM copy. An existing-project session opens its saved
     * Program with -process instead of importing the snapshot, so no DWARF
     * analyzer consumes a staged companion.
     */
    readonly skipCompanionDsym?: boolean;
  } = {},
): Promise<GhidraTargetSnapshot> => {
  if (!/^[a-f0-9]{64}$/u.test(expectedSha256))
    throw new TypeError("Ghidra target SHA-256 commitment is invalid");
  const snapshotFileName = ghidraSnapshotFileName(sourcePath, expectedSha256);
  const snapshotPath = join(runtimeRoot, snapshotFileName);
  const slice = options.slice;
  if ((options.platform ?? HOST_PLATFORM.platform) === "win32") {
    if (slice !== undefined)
      throw new TypeError("Windows Ghidra snapshots cannot thin a slice");
    const observed = await windowsPrivateRuntime(runtimeRoot)
      .snapshot(sourcePath, snapshotFileName, options.signal)
      .catch((cause: unknown) => {
        if (cause instanceof WindowsSnapshotCancelledError)
          throw new ArtifactReaderFailure("cancelled", cause.message, {
            cause,
            cancellation: { reason: cause.reason },
          });
        throw cause;
      });
    if (observed.sha256 !== expectedSha256)
      throw new AnalysisArtifactChangedError(
        "open_binary",
        sourcePath,
        `Ghidra target snapshot digest mismatch: expected ${expectedSha256}, observed ${observed.sha256}`,
      );
    return {
      path: snapshotPath,
      sha256: observed.sha256,
      companionDsymSha256: null,
      admission: { source: observed.source, snapshot: observed.snapshot },
    };
  }
  const resources = options.resourceScope ?? new ArtifactResourceScope();
  try {
    const snapshot = await resources.run(() =>
      withArtifactRegularFile(
        sourcePath,
        resources,
        options.signal,
        async ({ handle: source }) => {
          const initial = await source.stat({ bigint: true });
          assertArtifactReadActive(options.signal);
          return await withArtifactFileHandle(
            snapshotPath,
            await open(snapshotPath, "wx", 0o600),
            resources,
            options.signal,
            async (destination) => {
              await destination.chmod(0o600);
              const hash = createHash("sha256");
              const sliceHash =
                slice === undefined ? undefined : createHash("sha256");
              let position = 0;
              let written = 0;
              const input = readArtifactFileChunks(source, {
                end: initial.size,
                signal: options.signal,
              });
              for await (const chunk of input) {
                assertArtifactReadActive(options.signal);
                hash.update(chunk);
                const start =
                  slice === undefined
                    ? 0
                    : Math.max(0, slice.offset - position);
                const end =
                  slice === undefined
                    ? chunk.length
                    : Math.min(
                        chunk.length,
                        slice.offset + slice.size - position,
                      );
                position += chunk.length;
                // A chunk outside the slice has end <= start; a negative
                // subarray bound would count from the chunk's end instead.
                const bytes =
                  end <= start ? undefined : chunk.subarray(start, end);
                const output = options.keepContainer === true ? chunk : bytes;
                // writeFile completes the entire supplied chunk at the current
                // descriptor offset. Only this owner closes either descriptor.
                if (output !== undefined) await destination.writeFile(output);
                if (bytes !== undefined) {
                  sliceHash?.update(bytes);
                  written += bytes.length;
                }
                assertArtifactReadActive(options.signal);
              }
              const coverage = input.readCoverage();
              const observed = hash.digest("hex");
              const after = await source.stat({ bigint: true });
              if (
                coverage.kind !== "complete" ||
                coverage.bytes !== initial.size ||
                !sameRegularFileState(initial, after) ||
                observed !== expectedSha256 ||
                (slice !== undefined && written !== slice.size)
              )
                throw new AnalysisArtifactChangedError(
                  "open_binary",
                  sourcePath,
                  `Ghidra target snapshot digest or source identity changed: expected ${expectedSha256}, observed ${observed}`,
                );
              assertArtifactReadActive(options.signal);
              const sliceSha256 = sliceHash?.digest("hex");
              return options.keepContainer === true && sliceSha256 !== undefined
                ? {
                    path: snapshotPath,
                    sha256: observed,
                    sourceSha256: sliceSha256,
                  }
                : { path: snapshotPath, sha256: sliceSha256 ?? observed };
            },
          );
        },
        "follow",
      ),
    );
    // Xcode 17 clang keeps all DWARF in a sibling <name>.dSYM bundle while the
    // staged Mach-O keeps no __debug_info. Ghidra's DWARFAnalyzer only discovers
    // a bundle named after the staged executable's path, so stage a renamed copy
    // next to the snapshot; the runtime root owner cleans it up with the tree.
    const companionDsymSha256 =
      options.skipCompanionDsym === true
        ? null
        : await stageCompanionDsym(
            sourcePath,
            snapshotPath,
            resources,
            options.signal,
            slice,
          );
    return { ...snapshot, companionDsymSha256 };
  } catch (cause: unknown) {
    // The private runtime owns partial snapshot entries. Its owner removes the
    // tree after every retained descriptor settles; do not unlink a raw name.
    throw mapArtifactFileFailure(cause, classifySnapshotFailure);
  }
};

const stageCompanionDsym = async (
  sourcePath: string,
  snapshotPath: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  slice?: UniversalMachOSlice,
): Promise<string | null> => {
  const sourceDwarf = companionDwarfPath(sourcePath);
  const stagedBundle = `${snapshotPath}.dSYM`;
  const stagedDwarf = join(
    stagedBundle,
    "Contents",
    "Resources",
    "DWARF",
    basename(snapshotPath),
  );
  try {
    if (!(await stat(sourceDwarf)).isFile()) return null;
    // Copy in bounded chunks so cancellation and startup-deadline expiry
    // interrupt even a large dSYM instead of blocking on one whole-file copy.
    return await withArtifactRegularFile(
      sourceDwarf,
      resources,
      signal,
      async ({ handle: source }) => {
        const initial = await source.stat({ bigint: true });
        assertArtifactReadActive(signal);
        const range =
          slice === undefined
            ? undefined
            : await withArtifactRegularFile(
                sourcePath,
                resources,
                signal,
                async ({ handle: target }) =>
                  selectCompanionDwarfRange(target, source, slice, signal),
              );
        // A universal target whose dSYM has no matching architecture keeps
        // the snapshot's unknown-symbol semantics instead of staging a fat
        // companion Ghidra cannot resolve.
        if (slice !== undefined && range === null) return null;
        const expected = range?.size ?? Number(initial.size);
        // An empty companion carries no DWARF; treat it like an absent one so
        // staging does not commit the empty-file digest the probe rejects.
        if (expected === 0) return null;
        await mkdir(dirname(stagedDwarf), { recursive: true });
        return await withArtifactFileHandle(
          stagedDwarf,
          await open(stagedDwarf, "wx", 0o600),
          resources,
          signal,
          async (destination) => {
            await destination.chmod(0o600);
            const hash = createHash("sha256");
            const start = range?.offset ?? 0;
            const input = readArtifactFileChunks(source, {
              start,
              end: start + Math.max(expected, 1) - 1,
              signal,
            });
            for await (const chunk of input) {
              assertArtifactReadActive(signal);
              await destination.writeFile(chunk);
              hash.update(chunk);
              assertArtifactReadActive(signal);
            }
            // A companion that shifts mid-copy would stage truncated or mixed
            // bytes; treat it like the digest probe and fall into the
            // optional-companion skip below instead of staging bad DWARF.
            const coverage = input.readCoverage();
            if (
              coverage.kind !== "complete" ||
              coverage.bytes !== BigInt(expected) ||
              !sameRegularFileState(
                initial,
                await source.stat({ bigint: true }),
              )
            )
              throw new RegularFileChangedError(sourceDwarf);
            return hash.digest("hex");
          },
        );
      },
      "follow",
    );
  } catch (cause: unknown) {
    if (companionCancelled(cause)) {
      // Cancellation stops the session whose runtime owner removes the whole
      // tree, so this removal stays advisory and must not mask the reason.
      await rm(stagedBundle, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw cause;
    }
    // A leftover bundle would be visible to Ghidra's DWARFAnalyzer without
    // its digest in the admitted profile. Continue without the companion
    // only after its staged bytes are confirmed absent; a failed removal
    // propagates so the runtime owner keeps both the tree and the failure.
    try {
      await rm(stagedBundle, { recursive: true, force: true });
    } catch (removalCause: unknown) {
      // Keep the removal failure primary, but preserve the companion failure
      // that required the cleanup so diagnosis does not lose its cause.
      if (removalCause instanceof Error) removalCause.cause ??= cause;
      throw removalCause;
    }
    // A failed, retained descriptor close stays visible: the resource scope
    // owns its retry, and a null digest would hide that ownership.
    if (companionCleanupFailure(cause)) throw cause;
    // DWARF is optional evidence: when the sibling bundle is absent,
    // unreadable, or has an unexpected layout, keep the snapshot and its
    // "unknown symbols" semantics instead of failing admission.
    return null;
  }
};

const classifySnapshotFailure = (cause: unknown): unknown => {
  if (cause instanceof NonRegularFileReadError)
    return new AnalysisArtifactChangedError(
      "open_binary",
      cause.path,
      "The selected Ghidra source is no longer a regular file",
      { cause },
    );
  if (!(cause instanceof Error) || !("code" in cause)) return cause;
  const path =
    "path" in cause && typeof cause.path === "string"
      ? cause.path
      : "Ghidra snapshot file";
  if (cause.code === "EACCES" || cause.code === "EPERM")
    return new AnalysisAccessDeniedError("open_binary", path, cause.code, {
      cause,
    });
  if (
    cause.code === "ENOENT" ||
    cause.code === "ENOTDIR" ||
    cause.code === "ELOOP"
  )
    return new AnalysisArtifactChangedError(
      "open_binary",
      path,
      `The selected Ghidra file could not be opened (${cause.code})`,
      { cause },
    );
  return cause;
};

/**
 * Filename Ghidra's loader receives for one immutable snapshot.
 *
 * ComLoader accepts a provider name only when it ends in `.com`. Node's
 * `extname` treats a basename of `.com` as a dotfile with no extension, so
 * that name is preserved explicitly. Selection uses this same filename.
 */
export const ghidraSnapshotFileName = (
  sourcePath: string,
  sha256: string,
): string =>
  `target-${sha256.slice(0, 12)}${ghidraSnapshotExtension(sourcePath)}`;

const ghidraSnapshotExtension = (sourcePath: string): string =>
  /^\.com$/iu.test(basename(sourcePath)) ? ".com" : safeExtension(sourcePath);

const safeExtension = (path: string): string => {
  const extension = extname(path);
  return /^\.[A-Za-z0-9]{1,12}$/u.test(extension) ? extension : ".bin";
};

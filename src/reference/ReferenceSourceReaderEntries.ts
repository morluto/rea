import { isAborted } from "../domain/analysisErrorCore.js";
import { sameFileStatStamp } from "../filesystem/FileStatStamp.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import type { BigIntStats, Dir, Dirent } from "node:fs";
import { opendir, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
  ArtifactReaderFailure,
  type ArtifactCleanupAttempt,
} from "../resources/index.js";
import { OwnedDirectoryHandle } from "../filesystem/OwnedDirectoryHandle.js";
import {
  absoluteCallerPath,
  appendCallerPath,
} from "../filesystem/callerPath.js";
import {
  appendCleanupObservation,
  type AnalysisCleanupObservation,
} from "../domain/analysisErrorBase.js";
import { err, ok } from "../domain/result.js";

import {
  cancelled,
  entryFailure,
  failure,
  filesystemFailureDetail,
  safeSize,
  type FilesystemFailureDetail,
} from "./ReferenceSourceReaderErrors.js";
import { isPathWithinRoot } from "../domain/localPath.js";
import { pathFromRoot } from "./ReferenceSourceReaderPaths.js";
import { readStableFile } from "./ReferenceSourceReaderFile.js";
import { decodeDirectoryEntryName } from "../filesystem/decodeDirectoryEntryName.js";
import {
  validateDirectory,
  bigLstat,
} from "./ReferenceSourceReaderValidate.js";
import type {
  ReferenceSourceEntry,
  ReferenceSourceExclusionKind,
  ReferenceSourceFailureCode,
  ReferenceSourceResult,
} from "./ReferenceSourceReaderTypes.js";
import type {
  PendingDirectory,
  TraversalState,
} from "./ReferenceSourceReaderTraversal.js";

const recordDirectoryFailure = (
  state: TraversalState,
  absolute: string,
  code: ReferenceSourceFailureCode,
  message: string,
  localDiagnostic?: string,
): void => {
  if (absolute === state.root)
    state.rootFailure = { code, message: localDiagnostic ?? message };
  else
    state.entries.push(
      entryFailure(
        pathFromRoot(state.root, absolute),
        "directory",
        code,
        message,
        undefined,
        localDiagnostic,
      ),
    );
};

const OBSERVATION_WINDOW = 4;

const ahead = <T>(observation: Promise<T>): Promise<T> => {
  observation.catch(() => undefined);
  return observation;
};

export const prefetchDirectoryValidations = (state: TraversalState): void => {
  const { pending } = state;
  for (
    let index = pending.length - 1;
    index >= Math.max(0, pending.length - OBSERVATION_WINDOW) &&
    state.openingLookups < OBSERVATION_WINDOW;
    index -= 1
  ) {
    const directory = pending[index]!;
    if (directory.validation !== undefined) continue;
    state.openingLookups += 1;
    directory.validation = ahead(
      validateDirectory(
        state.root,
        state.rootIdentity,
        directory.path,
        state.signal,
      ).finally(() => {
        state.openingLookups -= 1;
      }),
    );
  }
};

export const traverseDirectory = async (
  state: TraversalState,
  current: PendingDirectory,
): Promise<ReferenceSourceResult<undefined>> => {
  const before = await (current.validation ??
    validateDirectory(
      state.root,
      state.rootIdentity,
      current.path,
      state.signal,
    ));
  if (!before.ok) {
    recordDirectoryFailure(
      state,
      current.path,
      before.code,
      before.message,
      before.localDiagnostic,
    );
    return isAborted(state.signal)
      ? err(cancelled(state.signal))
      : ok(undefined);
  }
  if (isAborted(state.signal)) return err(cancelled(state.signal));
  const directories: PendingDirectory[] = [];
  let readFailure: FilesystemFailureDetail | undefined;
  let readFailureCause: { readonly value: unknown } | undefined;
  // A cancelled entry can still own a failed close. Resetting the traversal
  // result must not drop that remaining resource.
  let retainedCleanup: AnalysisCleanupObservation | undefined;
  const recordReadFailure = (
    detail: FilesystemFailureDetail,
  ): FilesystemFailureDetail => {
    recordDirectoryFailure(
      state,
      current.path,
      "io",
      detail.message,
      detail.localDiagnostic,
    );
    return detail;
  };
  let unrepresentableNameCount = 0;
  let firstUnrepresentableNameHex: string | undefined;
  let handle: Dir | undefined;
  try {
    handle = await opendir(current.path, {
      encoding: "buffer" as BufferEncoding,
    });
  } catch (cause: unknown) {
    readFailureCause = { value: cause };
    if (current.path === state.root) state.rootFailureCause = readFailureCause;
    readFailure = recordReadFailure(directoryReadFailure(cause));
  }
  if (handle !== undefined) {
    const owner = new OwnedDirectoryHandle(handle);
    let result: ReferenceSourceResult<undefined> = ok(undefined);
    let cleanup: ArtifactCleanupAttempt;
    const listed: { readonly name: string; readonly metadata: Metadata }[] = [];
    let listingComplete = false;
    let listingFailure:
      | {
          readonly detail: FilesystemFailureDetail;
          readonly cause?: { readonly value: unknown };
        }
      | undefined;
    try {
      result = isAborted(state.signal)
        ? err(cancelled(state.signal))
        : ((await state.beforeDirectory?.(
            pathFromRoot(state.root, current.path),
          )) ?? ok(undefined));
      while (result.ok && !isAborted(state.signal)) {
        while (
          !listingComplete &&
          listed.length < OBSERVATION_WINDOW &&
          !isAborted(state.signal)
        ) {
          let child: Dirent | null;
          try {
            child = await handle.read();
          } catch (cause: unknown) {
            listingFailure = {
              detail: directoryReadFailure(cause),
              cause: { value: cause },
            };
            listingComplete = true;
            break;
          }
          if (child === null) {
            listingComplete = true;
            break;
          }
          if (!Buffer.isBuffer(child.name)) {
            listingFailure = {
              detail: {
                message: "Directory entry name was not returned as raw bytes",
              },
            };
            listingComplete = true;
            break;
          }
          const decoded = decodeDirectoryEntryName(child.name);
          if (decoded.kind === "unrepresentable") {
            unrepresentableNameCount += 1;
            firstUnrepresentableNameHex ??= decoded.rawHex;
            continue;
          }
          listed.push({
            name: decoded.name,
            metadata: ahead(readMetadata(join(current.path, decoded.name))),
          });
        }
        const next = listed.shift();
        if (next === undefined) break;
        result = await processEntry(
          state,
          current,
          next.name,
          next.metadata,
          directories,
        );
      }
      if (
        listingFailure !== undefined &&
        (result.ok || result.error.code === "cancelled")
      ) {
        retainedCleanup = result.ok ? undefined : result.error.cleanup;
        result = ok(undefined);
        readFailureCause = listingFailure.cause;
        if (current.path === state.root && readFailureCause !== undefined)
          state.rootFailureCause = readFailureCause;
        readFailure = recordReadFailure(listingFailure.detail);
      }
    } finally {
      await Promise.allSettled(listed.map(({ metadata }) => metadata));
      cleanup = await state.resources.release({
        kind: "directory-handle",
        handle: owner,
        resource: current.path,
      });
    }
    if (cleanup.kind === "failed") {
      const observation = ArtifactReaderFailure.cleanupObservation(
        cleanup.cause,
        current.path,
      );
      const previous = result.ok ? retainedCleanup : result.error.cleanup;
      const primary = result.ok
        ? readFailure !== undefined
          ? {
              ...failure(
                "io",
                readFailure.localDiagnostic ?? readFailure.message,
              ),
              ...(readFailureCause === undefined
                ? {}
                : { cause: readFailureCause.value }),
            }
          : isAborted(state.signal)
            ? cancelled(state.signal)
            : failure(
                "io",
                `Reference directory cleanup failed: ${current.path}`,
              )
        : result.error;
      return err({
        ...primary,
        cleanup: appendCleanupObservation(previous, observation),
        cause: Object.hasOwn(primary, "cause") ? primary.cause : cleanup.cause,
      });
    }
    if (!result.ok) return result;
  }
  if (readFailure !== undefined) {
    scheduleObservedDirectories(state, directories);
    const directoryFailure = {
      ...failure("io", readFailure.localDiagnostic ?? readFailure.message),
      ...(readFailureCause === undefined
        ? {}
        : { cause: readFailureCause.value }),
      ...(retainedCleanup === undefined ? {} : { cleanup: retainedCleanup }),
    };
    return isAborted(state.signal) || retainedCleanup !== undefined
      ? err(directoryFailure)
      : ok(undefined);
  }
  if (isAborted(state.signal)) return err(cancelled(state.signal));
  const settled = validateDirectory(
    state.root,
    state.rootIdentity,
    current.path,
    state.signal,
  ).then((after) => {
    if (!after.ok || !sameFileStatStamp(before.stats, after.stats))
      recordDirectoryFailure(
        state,
        current.path,
        after.ok ? "changed" : after.code,
        after.ok ? "Directory changed while it was read" : after.message,
        after.ok ? undefined : after.localDiagnostic,
      );
    else if (isAborted(state.signal)) return;
    else if (unrepresentableNameCount > 0)
      recordDirectoryFailure(
        state,
        current.path,
        "unsupported",
        `Directory contains ${String(unrepresentableNameCount)} entry name(s) that are not valid UTF-8; no filesystem operations were performed for them. First raw basename bytes: ${firstUnrepresentableNameHex ?? "unknown"}.`,
      );
    else if (current.path !== state.root)
      state.entries.push({
        status: "read",
        kind: "directory",
        path: pathFromRoot(state.root, current.path),
      });
  });
  scheduleObservedDirectories(state, directories);
  state.settling.push(ahead(settled));
  if (state.settling.length > OBSERVATION_WINDOW) await state.settling.shift();
  return ok(undefined);
};

export const settleDirectoryAdmissions = async (
  state: TraversalState,
): Promise<void> => {
  const settled = await Promise.allSettled(state.settling.splice(0));
  const thrown = settled.find((outcome) => outcome.status === "rejected");
  if (thrown !== undefined) throw thrown.reason;
};

const scheduleObservedDirectories = (
  state: TraversalState,
  directories: PendingDirectory[],
): void => {
  for (const directory of directories.reverse()) state.pending.push(directory);
};

const directoryReadFailure = (cause: unknown): FilesystemFailureDetail => {
  const detail = filesystemFailureDetail(cause, "Directory could not be read");
  if (detail === undefined) throw cause;
  return detail;
};

type Metadata = Promise<
  | { readonly ok: true; readonly value: BigIntStats }
  | ({ readonly ok: false } & FilesystemFailureDetail)
>;

const readMetadata = async (path: string): Metadata => {
  try {
    return { ok: true, value: await bigLstat(path) };
  } catch (cause: unknown) {
    const detail = filesystemFailureDetail(
      cause,
      "Entry metadata could not be read",
    );
    if (detail === undefined) throw cause;
    return { ok: false, ...detail };
  }
};

const processEntry = async (
  state: TraversalState,
  current: PendingDirectory,
  name: string,
  metadataLookup: Metadata,
  directories: PendingDirectory[],
): Promise<ReferenceSourceResult<undefined>> => {
  const absolute = join(current.path, name);
  const path = pathFromRoot(state.root, absolute);
  const metadata = await metadataLookup;
  if (!metadata.ok) {
    const excluded = applyExclusion(state.shouldExclude, path, "unknown");
    if (!excluded.ok)
      return {
        ok: false,
        error: failure("io", "Reference source exclusion check failed"),
      };
    if (excluded.value) {
      state.exclusions.push({ path, kind: "unknown" });
      return { ok: true, value: undefined };
    }
    state.entries.push(
      entryFailure(
        path,
        "unknown",
        "io",
        metadata.message,
        undefined,
        metadata.localDiagnostic,
      ),
    );
    return isAborted(state.signal)
      ? err(cancelled(state.signal))
      : ok(undefined);
  }
  if (isAborted(state.signal)) return err(cancelled(state.signal));
  const kind = metadata.value.isSymbolicLink()
    ? "symlink"
    : metadata.value.isDirectory()
      ? "directory"
      : metadata.value.isFile()
        ? "file"
        : "other";
  const excluded = applyExclusion(state.shouldExclude, path, kind);
  if (!excluded.ok)
    return {
      ok: false,
      error: {
        tag: "reference-source-reader",
        code: "io",
        message: "Reference source exclusion check failed",
      },
    };
  if (excluded.value) {
    state.exclusions.push({ path, kind });
    return { ok: true, value: undefined };
  }
  if (isAborted(state.signal))
    return { ok: false, error: cancelled(state.signal) };
  if (kind === "symlink")
    state.entries.push(
      await readStableSymlinkTarget(
        absolute,
        path,
        metadata.value,
        state.signal,
        () => readSymlinkTarget(state.root, absolute, path),
      ),
    );
  else if (kind === "directory") {
    directories.push({ path: absolute });
  } else if (kind !== "file")
    state.entries.push(
      entryFailure(
        path,
        "other",
        "unsupported",
        "Entry is not a regular file",
        safeSize(metadata.value.size),
      ),
    );
  else return processFileEntry(state, absolute, path, metadata.value);
  return { ok: true, value: undefined };
};

const processFileEntry = async (
  state: TraversalState,
  absolute: string,
  path: string,
  metadata: BigIntStats,
): Promise<ReferenceSourceResult<undefined>> => {
  const result = await readStableFile({
    resources: state.resources,
    root: state.root,
    rootIdentity: state.rootIdentity,
    absolute,
    path,
    expected: metadata,
    ...(state.signal === undefined ? {} : { signal: state.signal }),
  });
  const { entry } = result;
  if (entry.status === "read" && entry.kind === "file")
    state.bytesRead += entry.bytes.byteLength;
  state.entries.push(entry);
  if (result.cleanup !== undefined)
    return err({
      tag: "reference-source-reader",
      code:
        entry.status === "failed" && entry.code === "cancelled"
          ? "cancelled"
          : "io",
      message:
        entry.status === "failed"
          ? entry.message
          : `Reference file cleanup failed: ${path}`,
      cleanup: result.cleanup,
      ...(entry.status === "failed" &&
      entry.code === "cancelled" &&
      state.signal?.aborted === true
        ? { cause: state.signal.reason }
        : {}),
    });
  return ok(undefined);
};

export const readStableSymlinkTarget = async (
  absolute: string,
  path: string,
  expected: BigIntStats,
  signal: AbortSignal | undefined,
  readTarget: () => Promise<ReferenceSourceEntry>,
): Promise<ReferenceSourceEntry> => {
  try {
    const before = await bigLstat(absolute);
    if (isAborted(signal)) return cancelledSymlink(path);
    if (!before.isSymbolicLink() || !sameFileStatStamp(expected, before))
      return changedSymlink(path);
    const observed = await readTarget();
    if (observed.status === "failed") return observed;
    if (isAborted(signal)) return cancelledSymlink(path);
    const after = await bigLstat(absolute);
    if (isAborted(signal)) return cancelledSymlink(path);
    if (!after.isSymbolicLink() || !sameFileStatStamp(expected, after))
      return changedSymlink(path);
    return observed;
  } catch (cause: unknown) {
    const code =
      cause instanceof Error ? Reflect.get(cause, "code") : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return changedSymlink(path);
    const detail = filesystemFailureDetail(
      cause,
      "Symbolic link target could not be read safely",
    );
    if (detail === undefined) throw cause;
    return entryFailure(
      path,
      "symlink",
      "io",
      detail.message,
      undefined,
      detail.localDiagnostic,
    );
  }
};

const cancelledSymlink = (path: string) =>
  entryFailure(path, "symlink", "cancelled", "Symlink inspection cancelled");

const changedSymlink = (path: string) =>
  entryFailure(
    path,
    "symlink",
    "changed",
    "Symbolic link changed while its target was read",
  );

const readSymlinkTarget = async (
  root: string,
  absolute: string,
  path: string,
): Promise<ReferenceSourceEntry> => {
  let rawTarget: Buffer;
  try {
    rawTarget = await readlink(absolute, { encoding: "buffer" });
  } catch (cause: unknown) {
    if (cause instanceof Error && Reflect.get(cause, "code") === "EINVAL")
      return changedSymlink(path);
    throw cause;
  }
  let target: string;
  try {
    target = decodeStrictUtf8(rawTarget, "preserve");
  } catch {
    return entryFailure(
      path,
      "symlink",
      "unsupported",
      `Symlink target is not valid UTF-8 (raw target bytes: ${rawTarget.toString("hex")})`,
    );
  }
  const nativeTarget = absoluteCallerPath(target, { cwd: dirname(absolute) });
  let canonicalTarget: string;
  try {
    await stat(nativeTarget);
    canonicalTarget = await realpath(nativeTarget);
  } catch (cause: unknown) {
    const code =
      cause instanceof Error ? Reflect.get(cause, "code") : undefined;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw cause;
    return {
      status: "read",
      kind: "symlink",
      path,
      target: await missingSymlinkPath(root, nativeTarget, code === "ENOENT"),
      targetState: "missing",
    };
  }
  const internal = isPathWithinRoot(root, canonicalTarget);
  return {
    status: "read",
    kind: "symlink",
    path,
    target: internal ? pathFromRoot(root, canonicalTarget) : canonicalTarget,
    targetState: internal ? "internal" : "external",
  };
};

const missingSymlinkPath = async (
  root: string,
  target: string,
  missingFinalComponent: boolean,
): Promise<string> => {
  if (basename(target) === "..") return target;
  let parent: string;
  try {
    await stat(dirname(target));
    parent = await realpath(dirname(target));
  } catch (cause: unknown) {
    const code =
      cause instanceof Error ? Reflect.get(cause, "code") : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return target;
    throw cause;
  }
  const candidate = appendCallerPath(parent, basename(target));
  const directoryRequired = target.endsWith(sep);
  if (directoryRequired && !missingFinalComponent) return `${candidate}${sep}`;
  const internal = isPathWithinRoot(root, candidate);
  const scoped = internal ? pathFromRoot(root, candidate) : candidate;
  return directoryRequired ? `${scoped}${internal ? "/" : sep}` : scoped;
};

const applyExclusion = (
  shouldExclude:
    | ((path: string, kind: ReferenceSourceExclusionKind) => boolean)
    | undefined,
  path: string,
  kind: ReferenceSourceExclusionKind,
): { readonly ok: true; readonly value: boolean } | { readonly ok: false } => {
  try {
    return { ok: true, value: shouldExclude?.(path, kind) === true };
  } catch (cause: unknown) {
    void cause;
    return { ok: false };
  }
};

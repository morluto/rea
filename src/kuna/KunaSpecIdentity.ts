import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, opendir, readlink, realpath, stat } from "node:fs/promises";

import { z } from "zod";

import {
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { Deadline } from "../domain/deadline.js";
import { equalJsonValues, type JsonValue } from "../domain/jsonValue.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import {
  compareUnicodeCodePoints,
  compositeKey,
} from "../domain/unicodeCodePointOrder.js";
import { isQualifiedCallerPath } from "../filesystem/callerPath.js";
import { decodeDirectoryEntryName } from "../filesystem/decodeDirectoryEntryName.js";
import type { DirectoryEntryName } from "../filesystem/decodeDirectoryEntryName.js";
import { OwnedDirectoryHandle } from "../filesystem/OwnedDirectoryHandle.js";
import {
  RegularFileCancelled,
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import {
  RegularFileChangedError,
  RegularFileOperationCancelled,
  assertRegularFileActive,
} from "../filesystem/RegularFile.js";
import {
  hashStableFile,
  stableFileHashCause,
} from "../filesystem/StableFileHash.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  KUNA_SPEC_VARIABLES,
  kunaDeadlineTimeout,
  type KunaDeadline,
  type KunaSelectedSpec,
} from "./KunaConfiguration.js";

const specTreeTimeout = (
  options: KunaSpecIdentityOptions,
  cleanup?: { readonly reason: string; readonly resources: readonly string[] },
) =>
  kunaDeadlineTimeout(
    options.operation,
    options.deadline,
    "Reading the Kuna specification tree",
    cleanup === undefined ? undefined : { cleanup },
  );

/**
 * Why a selected tree has no content digest. A partial digest is not an
 * identity: it could alias a different tree, so the caller must not reuse it.
 */
export const KUNA_SPEC_UNKNOWN_REASONS = [
  "not_absolute",
  "not_directory",
  "unreadable",
  "limit",
  "cycle",
  "unstable",
] as const;

export type KunaSpecUnknownReason = (typeof KUNA_SPEC_UNKNOWN_REASONS)[number];

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * One selected specification tree. `reuse_fence` exists only when the bytes
 * could not be identified. A resolved profile mints that fence once; later
 * inspections and launches of the same path and reason reuse it, so the
 * export key matches the committed profile. A new resolution mints again.
 */
export const kunaExternalSpecRecordSchema = z.discriminatedUnion("status", [
  z.strictObject({
    variable: z.enum(KUNA_SPEC_VARIABLES),
    path: z.string().min(1),
    status: z.literal("identified"),
    sha256: z.string().regex(SHA256_PATTERN),
  }),
  z.strictObject({
    variable: z.enum(KUNA_SPEC_VARIABLES),
    path: z.string().min(1),
    status: z.literal("unknown"),
    reason: z.enum(KUNA_SPEC_UNKNOWN_REASONS),
    reuse_fence: z.string().uuid(),
  }),
]);

export type KunaExternalSpecRecord = z.infer<
  typeof kunaExternalSpecRecordSchema
>;

/**
 * Stop before a partial digest. These bounds keep installation from walking
 * an unbounded tree; crossing one yields `limit`, which is not reusable.
 */
const MAX_SPEC_TREE_ENTRIES = 100_000;
const MAX_SPEC_TREE_BYTES = 2 * 1024 ** 3;
const MAX_SPEC_TREE_DEPTH = 32;

/** A closeable owner the caller's resource scope can retry. */
export interface KunaSpecCloseOwner {
  close(): Promise<void>;
  readonly cleanupResources?: readonly string[];
}

/**
 * The clock for one specification read. `deadline` is the configured budget
 * the error reports. `budget` is the shared clock, so a spawn can charge the
 * scan and the child to one deadline. There is no unbounded read.
 */
export interface KunaSpecIdentityOptions {
  readonly operation: string;
  readonly deadline: KunaDeadline;
  readonly budget: Deadline;
  readonly platform: NodeJS.Platform;
  /** Caller cancellation. The budget abort is separate and reports a timeout. */
  readonly signal?: AbortSignal;
  /**
   * Entry allowance for one tree. Production uses the module bound. A smaller
   * value still returns the limit identity and does not hash a prefix.
   */
  readonly maxEntries?: number;
  /**
   * Unknown records already committed for this session. An unknown tree with
   * the same variable, path and reason reuses that record's fence.
   */
  readonly committed?: readonly KunaExternalSpecRecord[];
  /**
   * Register this exact lease with the caller's scope and return it. The
   * failure carries the same lease, so releasing the scope clears it.
   */
  readonly retainFailedClose: (
    owner: KunaSpecCloseOwner,
    resource: string,
  ) => AnalysisCleanupLease;
}

const committedFence = (
  spec: KunaSelectedSpec,
  reason: KunaSpecUnknownReason,
  committed: readonly KunaExternalSpecRecord[] | undefined,
): string => {
  const prior = committed?.find(
    (record) =>
      record.variable === spec.variable &&
      record.path === spec.path &&
      record.status === "unknown" &&
      record.reason === reason,
  );
  return prior?.status === "unknown" ? prior.reuse_fence : randomUUID();
};

const unknownSpec = (
  spec: KunaSelectedSpec,
  reason: KunaSpecUnknownReason,
  committed: readonly KunaExternalSpecRecord[] | undefined,
): KunaExternalSpecRecord => ({
  variable: spec.variable,
  path: spec.path,
  status: "unknown",
  reason,
  reuse_fence: committedFence(spec, reason, committed),
});

/** Parse a committed profile's specification records, or undefined when absent. */
export const committedKunaExternalSpecs = (
  value: JsonValue | undefined,
): readonly KunaExternalSpecRecord[] | undefined => {
  if (value === undefined) return undefined;
  const parsed = z.array(kunaExternalSpecRecordSchema).safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const withoutReuseFence = (record: KunaExternalSpecRecord): JsonValue => {
  if (record.status === "identified") return { ...record };
  const { reuse_fence: _reuseFence, ...identity } = record;
  return identity;
};

/** Identity comparable across inspections. The reuse fence is not content. */
export const comparableKunaExternalSpecs = (
  specs: readonly KunaExternalSpecRecord[],
): JsonValue => specs.map(withoutReuseFence);

/**
 * Profile and cache material. Omitted when nothing was selected, so an
 * installation without external specifications keeps its previous profile
 * digest and export key. An unknown tree keeps the profile's `reuse_fence`,
 * so a later inspection of the same tree does not mint a second identity.
 */
export const kunaExternalSpecParameter = (
  specs: readonly KunaExternalSpecRecord[],
): JsonValue | undefined =>
  specs.length === 0 ? undefined : (specs as unknown as JsonValue);

/**
 * True when a committed profile describes the same specification paths and
 * content digests as this inspection. The reuse fence is the profile's
 * stable identity for an unknown tree, so it is not a content difference.
 */
export const sameKunaExternalSpecs = (
  committed: JsonValue | undefined,
  observed: readonly KunaExternalSpecRecord[],
): boolean => {
  if (committed === undefined) return observed.length === 0;
  const parsed = z.array(kunaExternalSpecRecordSchema).safeParse(committed);
  if (!parsed.success) return false;
  return equalJsonValues(
    parsed.data.map(withoutReuseFence),
    observed.map(withoutReuseFence),
  );
};

const fatalIdentityFailure = (cause: unknown): boolean =>
  cause instanceof ArtifactReaderFailure ||
  cause instanceof RegularFileCleanupFailure ||
  cause instanceof RegularFileCancelled ||
  cause instanceof RegularFileOperationCancelled ||
  regularFileCancellation(cause) !== undefined;

const errorCode = (cause: unknown): string | undefined => {
  const inner = stableFileHashCause(cause);
  return typeof inner === "object" &&
    inner !== null &&
    "code" in inner &&
    typeof inner.code === "string"
    ? inner.code
    : undefined;
};

const hashFailureReason = (cause: unknown): "unstable" | "unreadable" => {
  const inner = stableFileHashCause(cause);
  return inner instanceof RegularFileChangedError ? "unstable" : "unreadable";
};

const nodeIdentity = (stats: Stats): string =>
  `${String(stats.dev)}:${String(stats.ino)}`;

const fileType = (stats: Stats): string => {
  if (stats.isFIFO()) return "fifo";
  if (stats.isSocket()) return "socket";
  if (stats.isBlockDevice()) return "block";
  if (stats.isCharacterDevice()) return "character";
  return "unknown";
};

const pathKey = (path: readonly DirectoryEntryName[]): string =>
  compositeKey(
    path.map((component) =>
      component.kind === "decoded"
        ? ["decoded", component.name]
        : ["unrepresentable", component.rawHex],
    ),
  );

type TreeEntry = {
  readonly path: readonly DirectoryEntryName[];
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly sha256?: string;
  readonly bytes?: number;
  readonly target?: DirectoryEntryName;
  readonly fileType?: string;
};

interface WalkFrame {
  readonly directory: string;
  readonly components: readonly DirectoryEntryName[];
  readonly depth: number;
}

const usableComponent = (
  component: DirectoryEntryName,
): component is { readonly kind: "decoded"; readonly name: string } =>
  component.kind === "decoded" &&
  component.name !== "" &&
  component.name !== "." &&
  component.name !== ".." &&
  !component.name.includes("/") &&
  !component.name.includes("\\") &&
  !component.name.includes("\0");

const childPath = (directory: string, name: string): string =>
  directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;

const copyEntryName = (raw: string | Buffer): Buffer =>
  Buffer.isBuffer(raw) ? Buffer.from(raw) : Buffer.from(raw);

/**
 * Read at most `remainingEntries` names. One extra read distinguishes a
 * directory that ends on the allowance from one that exceeds it, without
 * retaining the overflow name.
 */
const listDirectory = async (
  directory: string,
  options: KunaSpecIdentityOptions,
  remainingEntries: number,
): Promise<{
  readonly names: readonly Buffer[];
  readonly limited: boolean;
}> => {
  assertRegularFileActive(options.signal);
  const owner = new OwnedDirectoryHandle(
    await opendir(directory, { encoding: "buffer" as BufferEncoding }),
  );
  const names: Buffer[] = [];
  let failure: unknown;
  let limited = false;
  try {
    for (;;) {
      assertRegularFileActive(options.signal);
      if (names.length >= remainingEntries) {
        const extra = await owner.handle.read();
        limited = extra !== null;
        break;
      }
      const entry = await owner.handle.read();
      if (entry === null) break;
      names.push(copyEntryName(entry.name as string | Buffer));
    }
  } catch (cause: unknown) {
    failure = cause;
  }
  try {
    await owner.close();
  } catch (cause: unknown) {
    // One lease: the scope retains it, and the failure is bound to it.
    const closeOwner: KunaSpecCloseOwner = {
      close: () => owner.close(),
      cleanupResources: [directory],
    };
    const lease = options.retainFailedClose(closeOwner, directory);
    const cleanupFacts = {
      cause: failure ?? cause,
      cleanup: { reason: errorMessage(cause), resources: [directory] },
      cleanupLeases: [lease],
    };
    const message = `Could not close specification directory ${directory}: ${errorMessage(cause)}`;
    // An interrupted listing stays an interruption; the close failure is its
    // cleanup, as on the regular-file path. A close-time abort is an
    // interruption only when the listing finished without a failure, so a
    // later cancellation does not hide a physical read error.
    const interruption =
      regularFileCancellation(failure) ??
      (failure === undefined && options.signal?.aborted === true
        ? { reason: options.signal.reason }
        : undefined);
    throw interruption === undefined
      ? new ArtifactReaderFailure("unavailable", message, cleanupFacts)
      : new ArtifactReaderFailure("cancelled", message, {
          ...cleanupFacts,
          cancellation: interruption,
        });
  }
  if (failure !== undefined) throw failure;
  return { names, limited };
};

const readLinkTarget = async (
  path: string,
): Promise<DirectoryEntryName | undefined> => {
  try {
    return decodeDirectoryEntryName(await readlink(path));
  } catch {
    return undefined;
  }
};

interface DirectorySnapshot {
  readonly path: string;
  /** Names returned by the walk's listing, copied so a later re-list can compare them. */
  readonly names: readonly Buffer[];
}

interface WalkState {
  readonly entries: TreeEntry[];
  bytes: number;
  readonly seen: Set<string>;
  readonly stack: WalkFrame[];
  readonly directories: DirectorySnapshot[];
}

const hashTreeFile = async (
  path: string,
  size: number,
  state: WalkState,
  components: readonly DirectoryEntryName[],
  options: KunaSpecIdentityOptions,
): Promise<KunaSpecUnknownReason | undefined> => {
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_SPEC_TREE_BYTES - state.bytes
  )
    return "limit";
  try {
    const hashed = await hashStableFile(path, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      retainFailedClose: (owner) => options.retainFailedClose(owner, path),
    });
    state.bytes += hashed.bytes;
    if (state.bytes > MAX_SPEC_TREE_BYTES) return "limit";
    state.entries.push({
      path: components,
      kind: "file",
      sha256: hashed.sha256,
      bytes: hashed.bytes,
    });
    return undefined;
  } catch (cause: unknown) {
    if (fatalIdentityFailure(cause)) throw cause;
    return hashFailureReason(cause);
  }
};

const walkChildren = async (
  frame: WalkFrame,
  state: WalkState,
  options: KunaSpecIdentityOptions,
): Promise<KunaSpecUnknownReason | undefined> => {
  if (frame.depth > MAX_SPEC_TREE_DEPTH) return "limit";
  const allowance = options.maxEntries ?? MAX_SPEC_TREE_ENTRIES;
  let listed: { readonly names: readonly Buffer[]; readonly limited: boolean };
  try {
    listed = await listDirectory(
      frame.directory,
      options,
      Math.max(0, allowance - state.entries.length),
    );
  } catch (cause: unknown) {
    if (fatalIdentityFailure(cause)) throw cause;
    return "unreadable";
  }
  if (listed.limited) return "limit";
  state.directories.push({
    path: frame.directory,
    names: listed.names.map((name) => Buffer.from(name)),
  });
  for (const rawName of listed.names) {
    assertRegularFileActive(options.signal);
    if (state.entries.length >= allowance) return "limit";
    const component = decodeDirectoryEntryName(rawName);
    if (!usableComponent(component)) return "unreadable";
    const components = [...frame.components, component];
    const path = childPath(frame.directory, component.name);
    const reason = await considerChild(
      path,
      components,
      frame.depth,
      state,
      options,
    );
    if (reason !== undefined) return reason;
  }
  return undefined;
};

const considerChild = async (
  path: string,
  components: readonly DirectoryEntryName[],
  depth: number,
  state: WalkState,
  options: KunaSpecIdentityOptions,
): Promise<KunaSpecUnknownReason | undefined> => {
  let linked: Stats;
  try {
    linked = await lstat(path);
  } catch (cause: unknown) {
    if (fatalIdentityFailure(cause)) throw cause;
    return "unreadable";
  }
  if (linked.isSymbolicLink())
    return considerSymlink(path, components, depth, state, options);
  if (linked.isDirectory())
    return queueDirectory(path, linked, components, depth, state);
  if (linked.isFile())
    return hashTreeFile(path, linked.size, state, components, options);
  state.entries.push({
    path: components,
    kind: "other",
    fileType: fileType(linked),
  });
  return undefined;
};

const queueDirectory = (
  directory: string,
  stats: Stats,
  components: readonly DirectoryEntryName[],
  depth: number,
  state: WalkState,
): KunaSpecUnknownReason | undefined => {
  const identity = nodeIdentity(stats);
  if (state.seen.has(identity)) return "cycle";
  state.seen.add(identity);
  state.entries.push({ path: components, kind: "directory" });
  state.stack.push({ directory, components, depth: depth + 1 });
  return undefined;
};

const considerSymlink = async (
  path: string,
  components: readonly DirectoryEntryName[],
  depth: number,
  state: WalkState,
  options: KunaSpecIdentityOptions,
): Promise<KunaSpecUnknownReason | undefined> => {
  let followed: Stats;
  try {
    followed = await stat(path);
  } catch (cause: unknown) {
    if (fatalIdentityFailure(cause)) throw cause;
    if (errorCode(cause) === "ELOOP") return "cycle";
    if (errorCode(cause) !== "ENOENT") return "unreadable";
    const target = await readLinkTarget(path);
    if (target === undefined) return "unreadable";
    state.entries.push({ path: components, kind: "symlink", target });
    return undefined;
  }
  if (followed.isDirectory()) {
    let resolved: string;
    try {
      resolved = await realpath(path);
    } catch (cause: unknown) {
      if (fatalIdentityFailure(cause)) throw cause;
      return errorCode(cause) === "ELOOP" ? "cycle" : "unreadable";
    }
    return queueDirectory(resolved, followed, components, depth, state);
  }
  if (followed.isFile())
    return hashTreeFile(path, followed.size, state, components, options);
  state.entries.push({
    path: components,
    kind: "other",
    fileType: fileType(followed),
  });
  return undefined;
};

const directoryNameKey = (name: Buffer): string => name.toString("hex");

const sameDirectoryNames = (
  left: readonly Buffer[],
  right: readonly Buffer[],
): boolean => {
  if (left.length !== right.length) return false;
  const listed = left.map(directoryNameKey).sort();
  const again = right.map(directoryNameKey).sort();
  return listed.every((name, index) => name === again[index]);
};

/**
 * Re-list every directory the walk accepted. A name added or removed after
 * that listing is a different tree, so the digest is not an identity.
 */
const directoryChangedDuringWalk = async (
  state: WalkState,
  options: KunaSpecIdentityOptions,
): Promise<KunaSpecUnknownReason | undefined> => {
  for (const directory of state.directories) {
    let listed: {
      readonly names: readonly Buffer[];
      readonly limited: boolean;
    };
    try {
      listed = await listDirectory(
        directory.path,
        options,
        directory.names.length,
      );
    } catch (cause: unknown) {
      if (fatalIdentityFailure(cause)) throw cause;
      return "unstable";
    }
    if (listed.limited || !sameDirectoryNames(listed.names, directory.names))
      return "unstable";
  }
  return undefined;
};

const identifySpecTree = async (
  root: string,
  options: KunaSpecIdentityOptions,
): Promise<
  | { readonly status: "identified"; readonly sha256: string }
  | { readonly status: "unknown"; readonly reason: KunaSpecUnknownReason }
> => {
  if (!isQualifiedCallerPath(root, options.platform))
    return { status: "unknown", reason: "not_absolute" };
  let rootStats: Stats;
  try {
    rootStats = await lstat(root);
  } catch (cause: unknown) {
    if (fatalIdentityFailure(cause)) throw cause;
    return {
      status: "unknown",
      reason: errorCode(cause) === "ENOTDIR" ? "not_directory" : "unreadable",
    };
  }
  let directory = root;
  if (rootStats.isSymbolicLink()) {
    try {
      directory = await realpath(root);
      rootStats = await lstat(directory);
    } catch (cause: unknown) {
      if (fatalIdentityFailure(cause)) throw cause;
      return {
        status: "unknown",
        reason: errorCode(cause) === "ELOOP" ? "cycle" : "unreadable",
      };
    }
  }
  if (!rootStats.isDirectory())
    return { status: "unknown", reason: "not_directory" };
  const state: WalkState = {
    entries: [],
    bytes: 0,
    seen: new Set([nodeIdentity(rootStats)]),
    stack: [{ directory, components: [], depth: 0 }],
    directories: [],
  };
  while (state.stack.length > 0) {
    const frame = state.stack.pop();
    if (frame === undefined) break;
    const reason = await walkChildren(frame, state, options);
    if (reason !== undefined) return { status: "unknown", reason };
  }
  const changed = await directoryChangedDuringWalk(state, options);
  if (changed !== undefined) return { status: "unknown", reason: changed };
  state.entries.sort((left, right) =>
    compareUnicodeCodePoints(pathKey(left.path), pathKey(right.path)),
  );
  return {
    status: "identified",
    sha256: digestCanonicalValue(state.entries, "Kuna specification tree"),
  };
};

/** The cancellation recorded by an interrupted spec read, file or directory. */
const scanInterruption = (
  cause: unknown,
): { readonly reason: unknown } | undefined =>
  cause instanceof ArtifactReaderFailure
    ? cause.cancellation
    : regularFileCancellation(cause);

/**
 * An interrupted spec read whose file or directory close then failed: the
 * cleanup it still owes and the lease that retries it.
 */
const interruptedCleanup = (
  cause: unknown,
):
  | {
      readonly cleanup: {
        readonly reason: string;
        readonly resources: readonly string[];
      };
      readonly leases: readonly AnalysisCleanupLease[];
    }
  | undefined => {
  if (cause instanceof RegularFileCleanupFailure)
    return regularFileCancellation(cause) === undefined
      ? undefined
      : {
          cleanup: {
            reason: errorMessage(cause.cleanupCause),
            resources: [cause.path],
          },
          leases:
            cause.retainedClose instanceof AnalysisCleanupLease
              ? [cause.retainedClose]
              : [],
        };
  if (
    cause instanceof ArtifactReaderFailure &&
    cause.cancellation !== undefined &&
    cause.cleanup !== undefined
  )
    return { cleanup: cause.cleanup, leases: cause.cleanupLeases ?? [] };
  return undefined;
};

/** Bind the retained leases to the error that reports their cleanup. */
const withCleanup = <E extends AnalysisError>(
  error: E,
  leases: readonly AnalysisCleanupLease[],
): E => {
  if (leases.length > 0) new AnalysisCleanupLeaseGroup(error, [...leases]);
  return error;
};

const readKunaExternalSpecs = async (
  specs: readonly KunaSelectedSpec[],
  options: KunaSpecIdentityOptions,
): Promise<readonly KunaExternalSpecRecord[]> => {
  const identified: KunaExternalSpecRecord[] = [];
  for (const spec of specs) {
    assertRegularFileActive(options.signal);
    const tree = await identifySpecTree(spec.path, options);
    identified.push(
      tree.status === "identified"
        ? {
            variable: spec.variable,
            path: spec.path,
            status: "identified",
            sha256: tree.sha256,
          }
        : unknownSpec(spec, tree.reason, options.committed),
    );
  }
  return identified;
};

/**
 * Content identity of each selected specification tree, in variable order.
 * The walk stops when `budget` expires and reports that configured deadline.
 */
export const identifyKunaExternalSpecs = async (
  specs: readonly KunaSelectedSpec[],
  options: KunaSpecIdentityOptions,
): Promise<readonly KunaExternalSpecRecord[]> => {
  if (specs.length === 0) return [];
  if (options.budget.remainingMs() === 0) throw specTreeTimeout(options);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(OwnerCancellation.deadlineElapsed),
    options.budget.remainingMs(),
  );
  timer.unref();
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([options.signal, controller.signal]);
  try {
    const records = await readKunaExternalSpecs(specs, { ...options, signal });
    // The last read or close may finish after the deadline; that is not a
    // result inside the configured budget.
    assertRegularFileActive(signal);
    if (options.budget.expired()) throw specTreeTimeout(options);
    return records;
  } catch (cause: unknown) {
    // What stopped the read is the recorded interruption, not whichever
    // signal is aborted by the time cleanup has settled.
    const stopped = scanInterruption(cause);
    if (stopped === undefined) throw cause;
    const interrupted = interruptedCleanup(cause);
    if (
      controller.signal.aborted &&
      stopped.reason === controller.signal.reason
    )
      throw interrupted === undefined
        ? specTreeTimeout(options)
        : withCleanup(
            specTreeTimeout(options, interrupted.cleanup),
            interrupted.leases,
          );
    // A file close failure reports its cancellation downstream; a directory's
    // envelope keeps the caller's cancellation here.
    if (!(cause instanceof ArtifactReaderFailure) || interrupted === undefined)
      throw cause;
    throw withCleanup(
      cancelledBy(options.operation, carriedReason(stopped.reason), {
        cleanup: interrupted.cleanup,
      }),
      interrupted.leases,
    );
  } finally {
    clearTimeout(timer);
  }
};

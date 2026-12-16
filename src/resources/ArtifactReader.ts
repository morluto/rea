import type { FixedAllowance } from "../domain/fixedAllowanceRemediation.js";
import type { ArtifactReaderLimitFact } from "../domain/artifactReaderLimits.js";
import type {
  ArtifactAdmissionLimit,
  ArtifactIntegrityCheck,
  ArtifactLimitBoundary,
  ArtifactOperationError,
} from "../domain/artifactOperationError.js";
import type {
  ArtifactContainerIntegrityPair,
  ArtifactIntegrityClaim,
  ArtifactIntegrityDetails,
} from "../domain/artifactIntegrity.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { AnalysisCleanupLease } from "./AnalysisCleanupLease.js";
import type { Readable } from "node:stream";
import type {
  ArtifactCommand,
  ArtifactInventoryCoverage,
  ArtifactLinkTarget,
  ArtifactTraversalOmissionKind,
} from "../domain/artifactGraph.js";
import type { ZipPackageFormat } from "../domain/zipPackageFormat.js";
import {
  AnalysisError,
  appendCleanupObservation,
  type AnalysisCleanupObservation,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { LimitRef } from "../domain/parseFailure.js";
import {
  isFormatTargetFailureKind,
  type FormatTargetFailure,
  type FormatTargetFailureKind,
  type TargetFailureOf,
} from "../domain/targetFailure.js";
import { ParseFailureError } from "../domain/parseFailure.js";

/** One rejected close, with facts and optional authority from its owner. */
export interface ArtifactCleanupRejection {
  readonly cause: unknown;
  readonly cleanup: AnalysisCleanupObservation;
  readonly cleanupLeases?: readonly AnalysisCleanupLease[] | undefined;
}

export interface ArtifactReaderFailureOptions extends ErrorOptions {
  /** Recovery guidance established by the producing adapter, separate from diagnostics. */
  readonly userMessage?: string | undefined;
  /** Regular-file path observed behind a rejected selected symlink; retry still revalidates it. */
  readonly resolvedPath?: string | undefined;
  readonly cancellation?: { readonly reason: unknown } | undefined;
  readonly cleanup?: AnalysisCleanupObservation | undefined;
  /** Exact authority for all reported cleanup; undefined leaves ownership unknown. */
  readonly cleanupLeases?: readonly AnalysisCleanupLease[] | undefined;
  /** Independently rejected closes; retain their typed facts and ownership. */
  readonly cleanupRejections?: readonly ArtifactCleanupRejection[] | undefined;
  readonly partialObservation?: AnalysisPartialObservation | undefined;
  readonly secondaryFailures?: readonly ArtifactReaderFailure[];
  /** The constrained resource bound for a limit failure. */
  readonly boundary?: ArtifactLimitBoundary;
  /** For a `file-size` limit, the observed size the refused read needs. */
  readonly observedBytes?: bigint | undefined;
  /** Named admission whose recovery must not be inferred from other limit text. */
  readonly admission?: ArtifactAdmissionLimit;
  readonly readerLimit?: ArtifactReaderLimitFact;
  readonly parserLimit?: LimitRef;
  /** For a `limit` failure, the release-fixed allowance that refused the input. */
  readonly fixedAllowance?: ArtifactFixedLimit;
  /** For an `integrity` failure, the check that failed, when the reader names it. */
  readonly integrityCheck?: ArtifactIntegrityCheck | undefined;
  /**
   * For a `malformed`, `truncated` or `unsupported` failure, the format
   * owner's facts. Set by {@link artifactFormatFailure}.
   */
  readonly parseFailure?: FormatTargetFailure | undefined;
}

/** Archive-neutral entry metadata. Reader adapters never choose output paths. */
export interface ArtifactEntry {
  readonly path: string;
  /** Exact reader-source path or opaque key before logical path mapping. */
  readonly sourcePath?: string;
  readonly kind: "file" | "directory" | "symlink" | "slice" | "metadata";
  readonly declaredSize: number | null;
  readonly compressedSize: number | null;
  /** null means the source did not provide readable permission bits. */
  readonly executable: boolean | null;
  readonly encrypted: boolean;
  readonly byteOffset: number | null;
  /** Stored source extent; expanded size may differ for compressed members. */
  readonly byteLength?: number;
  readonly declaredIntegrity: ArtifactIntegrityClaim | null;
  readonly formatMetadata?: ArtifactFormatMetadata;
  readonly unpacked: boolean;
  readonly limitations: readonly string[];
  readonly adapterKey: string;
  /** A symlink's stored target, when the adapter read it; never followed. */
  readonly linkTarget?: ArtifactLinkTarget;
  /** Filesystem identity captured during traversal, when supplied by an adapter. */
  readonly sourceIdentity?: {
    readonly device: bigint;
    readonly inode: bigint;
    readonly size: bigint;
    readonly mode: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  };
}

/** Compare captured filesystem identity and mutable metadata at a read boundary. */
export const sameArtifactSourceIdentity = (
  expected: ArtifactEntry["sourceIdentity"],
  observed: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mode: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  },
): boolean =>
  expected !== undefined &&
  observed.dev === expected.device &&
  observed.ino === expected.inode &&
  observed.size === expected.size &&
  observed.mode === expected.mode &&
  observed.mtimeNs === expected.mtimeNs &&
  observed.ctimeNs === expected.ctimeNs;

/** Snapshot mutable entry metadata before the producer later validates open(). */
export const copyArtifactEntry = (entry: ArtifactEntry): ArtifactEntry => ({
  ...entry,
  limitations: [...entry.limitations],
  declaredIntegrity:
    entry.declaredIntegrity === null ? null : { ...entry.declaredIntegrity },
  ...(entry.formatMetadata === undefined
    ? {}
    : { formatMetadata: structuredClone(entry.formatMetadata) }),
  ...(entry.sourceIdentity === undefined
    ? {}
    : { sourceIdentity: { ...entry.sourceIdentity } }),
  ...(entry.linkTarget === undefined
    ? {}
    : { linkTarget: { ...entry.linkTarget } }),
});

/**
 * Require that an opened entry is one this reader produced, unchanged. Throws
 * the `integrity` failure naming `foreign-entry` when the reader has no such
 * entry, or `entry-metadata` when the supplied facts differ from it.
 */
export function assertProducedEntry<Produced extends ArtifactEntry>(
  entry: ArtifactEntry,
  produced: Produced | undefined,
  message: string,
): asserts produced is Produced {
  if (produced !== undefined && sameArtifactEntry(entry, produced)) return;
  throw new ArtifactReaderFailure("integrity", message, {
    integrityCheck: produced === undefined ? "foreign-entry" : "entry-metadata",
  });
}

/** Compare every portable and adapter-owned fact supplied with an entry. */
export const sameArtifactEntry = (
  entry: ArtifactEntry,
  produced: ArtifactEntry,
): boolean =>
  entry.path === produced.path &&
  entry.sourcePath === produced.sourcePath &&
  entry.kind === produced.kind &&
  entry.declaredSize === produced.declaredSize &&
  entry.compressedSize === produced.compressedSize &&
  entry.executable === produced.executable &&
  entry.encrypted === produced.encrypted &&
  entry.byteOffset === produced.byteOffset &&
  entry.byteLength === produced.byteLength &&
  sameDeclaredIntegrity(entry.declaredIntegrity, produced.declaredIntegrity) &&
  sameFormatMetadata(entry.formatMetadata, produced.formatMetadata) &&
  entry.unpacked === produced.unpacked &&
  entry.adapterKey === produced.adapterKey &&
  entry.limitations.length === produced.limitations.length &&
  entry.limitations.every(
    (limitation, index) => limitation === produced.limitations[index],
  ) &&
  entry.sourceIdentity?.device === produced.sourceIdentity?.device &&
  entry.sourceIdentity?.inode === produced.sourceIdentity?.inode &&
  entry.sourceIdentity?.size === produced.sourceIdentity?.size &&
  entry.sourceIdentity?.mode === produced.sourceIdentity?.mode &&
  entry.sourceIdentity?.mtimeNs === produced.sourceIdentity?.mtimeNs &&
  entry.sourceIdentity?.ctimeNs === produced.sourceIdentity?.ctimeNs;

const sameDeclaredIntegrity = (
  left: ArtifactEntry["declaredIntegrity"],
  right: ArtifactEntry["declaredIntegrity"],
): boolean =>
  left === right ||
  (left !== null &&
    left !== undefined &&
    right !== null &&
    right !== undefined &&
    left.algorithm === right.algorithm &&
    left.digest === right.digest);

/** Compare cloned JSON facts structurally while retaining the primitive fast path. */
const sameFormatMetadata = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameFormatMetadata(value, right[index]))
    );
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([key, value]) =>
        Object.hasOwn(right, key) &&
        sameFormatMetadata(value, Reflect.get(right, key)),
    )
  );
};

/** One entry or subtree deliberately excluded from a traversal. */
export interface ArtifactTraversalOmission {
  readonly path: string;
  readonly kind: ArtifactTraversalOmissionKind;
}

/** Facts from an exhausted traversal, separate from entry content certainty. */
export interface ArtifactReaderTraversal {
  readonly status: ArtifactInventoryCoverage["status"];
  readonly limitations: readonly string[];
  /** Number of directory entries examined, including names omitted before decoding. */
  readonly examinedEntries?: number;
}

/**
 * Per-iterator observation sink; adapters report intentional omissions without shared state.
 * A reader declares its coverage through `onCoverage` before its iterator ends,
 * including complete coverage; consumers that need a completeness claim
 * iterate through `declaredArtifactEntries`, which treats silence as unknown.
 */
export interface ArtifactTraversalOptions {
  readonly onOmission?: (omission: ArtifactTraversalOmission) => void;
  readonly onCoverage?: (coverage: ArtifactReaderTraversal) => void;
}

/** The sink of a traversal whose coverage feeds a completeness claim. */
export type ArtifactTraversalSink = Required<ArtifactTraversalOptions>;

/** Read-only adapter over one directory, archive, or virtual container. */
export interface ArtifactReader {
  readonly format:
    | "directory"
    | ZipPackageFormat
    | "asar"
    | "ines"
    | "game-boy-rom"
    | "gba-rom"
    | "nds"
    | "lua-bytecode"
    | "mega-drive-rom"
    | "n64-rom"
    | "psx-exe"
    | "godot-pck"
    | "unityfs"
    | "wxapkg"
    | "tar"
    | "ar"
    | "dotnet-resources"
    | "dds"
    | "glb"
    | "ktx"
    | "ktx2"
    | "ogg-opus"
    | "riff-xma2"
    | "bink2"
    | "vulkan-pipeline-cache"
    | "uimage"
    | "nso"
    | "nro"
    | "android-boot-image"
    | "android-dtbo"
    | "android-ota-payload"
    | "android-vbmeta"
    | "android-sparse-image"
    | "android-super-image"
    | "ubi-image"
    | "romfs"
    | "iso9660"
    | "uefi"
    | "pyinstaller"
    | "dotnet-bundle"
    | "dotnet-assembly"
    | "bun-standalone"
    | "deno-standalone"
    | "node-sea"
    | "intel-hex"
    | "srec"
    | "esp-image"
    | "uf2"
    | "dfuse"
    | "amiga-hunk"
    | "bflt"
    | "esp-flash-image"
    | "fit"
    | "windows-prefetch"
    | "swf"
    | "mcuboot"
    | "qualcomm-mbn"
    | "apple-img4"
    | "mql-program"
    | "esp8266-image"
    | "ntfs-mft"
    | "systemd-journal"
    | "auditd-log"
    | "kubernetes-audit-log"
    | "pkg"
    | "file";
  entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry>;
  open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable>;
  provenance(): readonly ArtifactCommand[];
  formatMetadata?(): ArtifactFormatMetadata | undefined;
  /** A checksum the container declares over its own bytes, with the observed value. */
  containerIntegrity?(): ArtifactContainerIntegrityPair | undefined;
  /** Bind materialization to the exact inventoried carrier before creating outputs. */
  prepareContainer?(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void>;
  close(): Promise<void>;
}

/** Typed adapter failure translated at provider boundary. */
/** A selected-file read whose own cleanup failed. */
export type CleanupFailedRead = ArtifactReaderFailure & {
  readonly cleanup: AnalysisCleanupObservation;
};

/** Why an artifact reader failed. */
export type ArtifactReaderFailureReason =
  | ArtifactOperationError["reason"]
  | FormatTargetFailure["kind"];

export class ArtifactReaderFailure extends Error {
  readonly userMessage: string | undefined;
  readonly resolvedPath: string | undefined;
  readonly cancellation: { readonly reason: unknown } | undefined;
  readonly cleanup: AnalysisCleanupObservation | undefined;
  readonly cleanupLeases: readonly AnalysisCleanupLease[] | undefined;
  readonly cleanupRejections: readonly ArtifactCleanupRejection[] | undefined;
  partialObservation: AnalysisPartialObservation | undefined;
  secondaryFailures: readonly ArtifactReaderFailure[] | undefined;
  /** The constrained bound for a `limit` reason, when the reader knows it. */
  readonly boundary: ArtifactLimitBoundary | undefined;
  readonly observedBytes: bigint | undefined;
  /** Named admission for a limit whose public recovery is owned by the producer. */
  readonly admission: ArtifactAdmissionLimit | undefined;
  readonly readerLimit: ArtifactReaderLimitFact | undefined;
  readonly parserLimit: LimitRef | undefined;
  readonly fixedAllowance: ArtifactFixedLimit | undefined;
  readonly integrityCheck: ArtifactIntegrityCheck | undefined;
  readonly parseFailure: FormatTargetFailure | undefined;

  /** An `integrity` failure names the check that failed. */
  constructor(
    reason: "integrity",
    message: string,
    options: ArtifactReaderFailureOptions & {
      readonly integrityCheck: ArtifactIntegrityCheck;
    },
    details?: ArtifactIntegrityDetails,
  );
  /** A format owner's refusal carries the owner's facts. */
  constructor(
    reason: FormatTargetFailure["kind"],
    message: string,
    options: ArtifactReaderFailureOptions & {
      readonly parseFailure: FormatTargetFailure;
    },
    details?: ArtifactIntegrityDetails,
  );
  constructor(
    reason: Exclude<
      ArtifactReaderFailureReason,
      "integrity" | FormatTargetFailure["kind"]
    >,
    message: string,
    options?: ArtifactReaderFailureOptions,
    details?: ArtifactIntegrityDetails,
  );
  /**
   * A rebuild whose reason is not a literal carries the check explicitly, as
   * {@link primaryFacts} does, so a rewrapped integrity failure keeps it.
   */
  constructor(
    reason: ArtifactReaderFailureReason,
    message: string,
    options: ArtifactReaderFailureOptions & {
      readonly integrityCheck: ArtifactIntegrityCheck | undefined;
    },
    details?: ArtifactIntegrityDetails,
  );
  constructor(
    readonly reason: ArtifactReaderFailureReason,
    message: string,
    options?: ArtifactReaderFailureOptions,
    readonly details?: ArtifactIntegrityDetails,
  ) {
    super(message, options);
    this.name = "ArtifactReaderFailure";
    this.userMessage = options?.userMessage;
    this.resolvedPath = options?.resolvedPath;
    this.cancellation =
      reason === "cancelled"
        ? (options?.cancellation ?? { reason: options?.cause })
        : undefined;
    this.cleanup = options?.cleanup;
    this.cleanupLeases =
      options?.cleanupLeases ?? (this.cleanup === undefined ? [] : undefined);
    this.cleanupRejections = options?.cleanupRejections;
    this.partialObservation = options?.partialObservation;
    this.secondaryFailures = options?.secondaryFailures;
    this.boundary = options?.boundary;
    this.observedBytes = options?.observedBytes;
    this.admission = options?.admission;
    this.readerLimit = options?.readerLimit;
    this.parserLimit = options?.parserLimit;
    this.fixedAllowance = options?.fixedAllowance;
    this.integrityCheck = options?.integrityCheck;
    this.parseFailure = isFormatTargetFailureKind(reason)
      ? options?.parseFailure
      : undefined;
  }

  /**
   * Reader-owned facts a rebuilt failure must keep. Each rebuild chooses its
   * own cause, cleanup, cancellation and partial observation.
   */
  primaryFacts(): Pick<
    ArtifactReaderFailureOptions,
    | "userMessage"
    | "resolvedPath"
    | "boundary"
    | "observedBytes"
    | "admission"
    | "readerLimit"
    | "parserLimit"
    | "fixedAllowance"
    | "parseFailure"
    | "secondaryFailures"
  > & { readonly integrityCheck: ArtifactIntegrityCheck | undefined } {
    return {
      ...(this.userMessage === undefined
        ? {}
        : { userMessage: this.userMessage }),
      ...(this.resolvedPath === undefined
        ? {}
        : { resolvedPath: this.resolvedPath }),
      ...(this.boundary === undefined ? {} : { boundary: this.boundary }),
      ...(this.observedBytes === undefined
        ? {}
        : { observedBytes: this.observedBytes }),
      ...(this.admission === undefined ? {} : { admission: this.admission }),
      ...(this.readerLimit === undefined
        ? {}
        : { readerLimit: this.readerLimit }),
      ...(this.parserLimit === undefined
        ? {}
        : { parserLimit: this.parserLimit }),
      ...(this.fixedAllowance === undefined
        ? {}
        : { fixedAllowance: this.fixedAllowance }),
      ...(this.parseFailure === undefined
        ? {}
        : { parseFailure: this.parseFailure }),
      ...(this.secondaryFailures === undefined
        ? {}
        : { secondaryFailures: this.secondaryFailures }),
      integrityCheck: this.integrityCheck,
    };
  }

  /** Retain completed facts when a later artifact step fails. */
  retainPartialObservation(observation: AnalysisPartialObservation): this {
    this.partialObservation ??= observation;
    return this;
  }

  retainSecondaryFailure(failure: ArtifactReaderFailure): this {
    this.secondaryFailures = [...(this.secondaryFailures ?? []), failure];
    return this;
  }

  /** Preserve the primary failure and observation. Supplied leases must cover all merged cleanup. */
  static withCleanup(
    cause: unknown,
    cleanup: AnalysisCleanupObservation,
    partialObservation?: AnalysisPartialObservation,
    cleanupLeases?: readonly AnalysisCleanupLease[],
    addedRejections?: readonly ArtifactCleanupRejection[],
  ): ArtifactReaderFailure {
    const primary =
      cause instanceof ArtifactReaderFailure
        ? cause
        : new ArtifactReaderFailure("io", errorMessage(cause), {
            cause,
            ...(cause instanceof AnalysisError
              ? {
                  partialObservation: cause.partialObservation,
                  ...(cause.cleanupIncomplete
                    ? {
                        cleanup: ArtifactReaderFailure.cleanupObservation(
                          cause,
                          [],
                        ),
                      }
                    : {}),
                }
              : {}),
          });
    const previousCleanup = primary.cleanup;
    const sameCleanup = previousCleanup === cleanup;
    const mergedObservation = partialObservation ?? primary.partialObservation;
    return new ArtifactReaderFailure(
      primary.reason,
      primary.message,
      {
        cause: primary,
        // The constrained bound survives cleanup wrapping, or a file-size
        // refusal would be reported as a memory constraint once a close fails.
        ...primary.primaryFacts(),
        cancellation: primary.cancellation,
        cleanup: sameCleanup
          ? cleanup
          : appendCleanupObservation(previousCleanup, cleanup),
        cleanupLeases:
          cleanupLeases ?? (sameCleanup ? primary.cleanupLeases : undefined),
        ...(primary.cleanupRejections === undefined
          ? {}
          : {
              cleanupRejections: sameCleanup
                ? primary.cleanupRejections
                : [
                    ...primary.cleanupRejections,
                    ...(addedRejections ?? [
                      { cause: undefined, cleanup, cleanupLeases },
                    ]),
                  ],
            }),
        ...(mergedObservation === undefined
          ? {}
          : { partialObservation: mergedObservation }),
      },
      primary.details,
    );
  }

  /** Give otherwise opaque cleanup failures a concrete owned resource. */
  static cleanupObservation(
    cause: unknown,
    resource: string | readonly string[],
  ): AnalysisCleanupObservation {
    if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined)
      return cause.cleanup;
    if (cause instanceof AnalysisError && cause.cleanupIncomplete)
      return {
        reason: cause.cleanup?.reason ?? cause.message,
        resources: [...cause.cleanupResources],
      };
    return {
      reason: errorMessage(cause),
      resources: typeof resource === "string" ? [resource] : [...resource],
    };
  }
}

/**
 * A release-fixed reader ceiling. The reader states its value, so a consumer
 * that carries the ceiling to another process or projection keeps it.
 */
export type ArtifactFixedLimit = FixedAllowance & {
  readonly limit: number;
  readonly unit: string;
};

/**
 * Refuse input above a release-fixed reader ceiling. `outcome` states what
 * exceeded it; CLI and MCP derive the recovery from the typed allowance.
 */
export const artifactFixedLimitFailure = (
  allowance: ArtifactFixedLimit,
  outcome: string,
  boundary: ArtifactLimitBoundary = "capacity",
  options?: ErrorOptions,
): ArtifactReaderFailure =>
  new ArtifactReaderFailure("limit", outcome, {
    ...options,
    boundary,
    userMessage: outcome,
    fixedAllowance: allowance,
  });

/** Where in the format a structure failed, when the reader knows it. */
export interface ArtifactFormatSite extends Omit<
  ArtifactReaderFailureOptions,
  "parseFailure"
> {
  readonly offset?: number;
  readonly field?: string;
}

/** A truncated structure's measured extents, when the reader measured them. */
export interface ArtifactTruncationSite extends ArtifactFormatSite {
  readonly availableBytes?: number;
  readonly requiredBytes?: number;
}

/**
 * A container reader's byte-structure failure, raised once by the reader that
 * owns `format`. The reason is the failure's own kind, so no consumer has to
 * reinterpret the message.
 */
export const artifactFormatFailure = (
  failure: FormatTargetFailure,
  options: Omit<ArtifactReaderFailureOptions, "parseFailure"> = {},
): ArtifactReaderFailure =>
  new ArtifactReaderFailure(failure.kind, failure.detail, {
    ...options,
    parseFailure: failure,
  });

const located = (offset: number | undefined, field: string | undefined) => ({
  ...(offset === undefined ? {} : { offset }),
  ...(field === undefined ? {} : { field }),
});

/** The bytes break `format`'s own rules. */
export const malformedArtifact = (
  format: string,
  detail: string,
  { offset, field, ...options }: ArtifactFormatSite = {},
): ArtifactReaderFailure =>
  artifactFormatFailure(
    { kind: "malformed", format, detail, ...located(offset, field) },
    options,
  );

/** Bind the diagnostic used when bytes break a named format's rules. */
export const malformedArtifactFor =
  (format: string, label: string) =>
  (detail: string, site?: ArtifactFormatSite): ArtifactReaderFailure =>
    malformedArtifact(format, `${label} is malformed: ${detail}`, site);

/**
 * The throwable for a failure a reader established. Bytes that came up short
 * after the file's size was measured mean the file changed during the read,
 * a read-coverage integrity failure; any other kind is the owner's parse
 * failure, which a stable-file owner re-verifies before reporting.
 */
export const readFailureError = (
  failure: FormatTargetFailure | TargetFailureOf<"changed">,
): ArtifactReaderFailure | ParseFailureError<FormatTargetFailureKind> =>
  failure.kind === "changed"
    ? new ArtifactReaderFailure("integrity", failure.detail, {
        integrityCheck: "read-coverage",
      })
    : new ParseFailureError(failure);

/**
 * The bytes use a form outside what this reader of `format` decodes.
 * `undecodedContent` says the input holds the content in that form.
 */
export const unsupportedArtifact = (
  format: string,
  detail: string,
  {
    offset,
    field,
    undecodedContent = false,
    ...options
  }: ArtifactFormatSite & { readonly undecodedContent?: boolean } = {},
): ArtifactReaderFailure =>
  artifactFormatFailure(
    {
      kind: "unsupported",
      format,
      detail,
      undecodedContent,
      ...located(offset, field),
    },
    options,
  );

/**
 * Bind the diagnostic used when bytes end before a structure `format` declares.
 * A reader whose only difference per call site is the format id and the label it
 * names shares this instead of restating the sentence.
 */
export const truncatedArtifactFor =
  (
    format: string,
    label: string,
  ): ((
    detail: string,
    site?: ArtifactTruncationSite,
  ) => ArtifactReaderFailure) =>
  (detail, site) =>
    truncatedArtifact(format, `${label} is truncated: ${detail}`, site);

/** The bytes end before a structure `format` declares. */
export const truncatedArtifact = (
  format: string,
  detail: string,
  {
    offset,
    field,
    availableBytes,
    requiredBytes,
    ...options
  }: ArtifactTruncationSite = {},
): ArtifactReaderFailure =>
  artifactFormatFailure(
    {
      kind: "truncated",
      format,
      detail,
      ...located(offset, field),
      // The model carries the measured end only as a complete pair.
      ...(availableBytes === undefined || requiredBytes === undefined
        ? {}
        : { extent: { availableBytes, requiredBytes } }),
    },
    options,
  );

/** Read explicit source authority; unrelated domain cleanup remains unresolved. */
export const artifactPrimaryCleanupLeases = (
  cause: unknown,
): readonly AnalysisCleanupLease[] | undefined =>
  cause instanceof ArtifactReaderFailure
    ? cause.cleanupLeases
    : cause instanceof AnalysisError && cause.cleanupIncomplete
      ? undefined
      : [];

/** Known member identities whose content cannot be read; never a reader shutdown. */
export class ArtifactEntryContentUnavailable extends ArtifactReaderFailure {
  readonly traversal: ArtifactReaderTraversal | undefined;
  constructor(
    message: string,
    readonly limitation: string,
    options?: ErrorOptions & { readonly traversal?: ArtifactReaderTraversal },
    details?: ArtifactIntegrityDetails,
  ) {
    super("unavailable", message, options, details);
    this.traversal = options?.traversal;
  }
}

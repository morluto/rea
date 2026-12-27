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

export interface ArtifactCleanupRejection {
  readonly cause: unknown;
  readonly cleanup: AnalysisCleanupObservation;
  readonly cleanupLeases?: readonly AnalysisCleanupLease[] | undefined;
}

export interface ArtifactReaderFailureOptions extends ErrorOptions {
  readonly userMessage?: string | undefined;
  readonly resolvedPath?: string | undefined;
  readonly cancellation?: { readonly reason: unknown } | undefined;
  readonly cleanup?: AnalysisCleanupObservation | undefined;
  readonly cleanupLeases?: readonly AnalysisCleanupLease[] | undefined;
  readonly cleanupRejections?: readonly ArtifactCleanupRejection[] | undefined;
  readonly partialObservation?: AnalysisPartialObservation | undefined;
  readonly secondaryFailures?: readonly ArtifactReaderFailure[];
  readonly boundary?: ArtifactLimitBoundary;
  readonly observedBytes?: bigint | undefined;
  /** Named admission whose recovery must not be inferred from other limit text. */
  readonly admission?: ArtifactAdmissionLimit;
  readonly readerLimit?: ArtifactReaderLimitFact;
  readonly parserLimit?: LimitRef;
  readonly fixedAllowance?: ArtifactFixedLimit;
  readonly integrityCheck?: ArtifactIntegrityCheck | undefined;
  readonly parseFailure?: FormatTargetFailure | undefined;
}

export interface ArtifactEntry {
  readonly path: string;
  readonly sourcePath?: string;
  readonly kind: "file" | "directory" | "symlink" | "slice" | "metadata";
  readonly declaredSize: number | null;
  readonly compressedSize: number | null;
  readonly executable: boolean | null;
  readonly encrypted: boolean;
  readonly byteOffset: number | null;
  readonly byteLength?: number;
  readonly declaredIntegrity: ArtifactIntegrityClaim | null;
  readonly formatMetadata?: ArtifactFormatMetadata;
  readonly unpacked: boolean;
  readonly limitations: readonly string[];
  readonly adapterKey: string;
  readonly linkTarget?: ArtifactLinkTarget;
  readonly sourceIdentity?: {
    readonly device: bigint;
    readonly inode: bigint;
    readonly size: bigint;
    readonly mode: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  };
}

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

export interface ArtifactTraversalOmission {
  readonly path: string;
  readonly kind: ArtifactTraversalOmissionKind;
}

export interface ArtifactReaderTraversal {
  readonly status: ArtifactInventoryCoverage["status"];
  readonly limitations: readonly string[];
  readonly examinedEntries?: number;
}

export interface ArtifactTraversalOptions {
  readonly onOmission?: (omission: ArtifactTraversalOmission) => void;
  readonly onCoverage?: (coverage: ArtifactReaderTraversal) => void;
}

export type ArtifactTraversalSink = Required<ArtifactTraversalOptions>;

export interface ArtifactReader {
  readonly format:
    | "directory"
    | ZipPackageFormat
    | "asar"
    | "ines"
    | "game-boy-rom"
    | "gba-rom"
    | "nds"
    | "renpy-archive"
    | "anvil-region"
    | "lua-bytecode"
    | "mega-drive-rom"
    | "n64-rom"
    | "psx-exe"
    | "godot-pck"
    | "qt-rcc"
    | "unityfs"
    | "wxapkg"
    | "jimage"
    | "tar"
    | "ar"
    | "dotnet-resources"
    | "baml"
    | "labview-rsrc"
    | "evtx"
    | "nettrace"
    | "windows-minidump"
    | "sqlite"
    | "hermes-bytecode"
    | "windows-shortcut"
    | "plist"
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
    | "ext4"
    | "erofs"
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
    | "apple-pef"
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
  rootLimitations?(): readonly string[];
  containerIntegrity?(): ArtifactContainerIntegrityPair | undefined;
  prepareContainer?(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void>;
  close(): Promise<void>;
}

export type CleanupFailedRead = ArtifactReaderFailure & {
  readonly cleanup: AnalysisCleanupObservation;
};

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
  readonly boundary: ArtifactLimitBoundary | undefined;
  readonly observedBytes: bigint | undefined;
  readonly admission: ArtifactAdmissionLimit | undefined;
  readonly readerLimit: ArtifactReaderLimitFact | undefined;
  readonly parserLimit: LimitRef | undefined;
  readonly fixedAllowance: ArtifactFixedLimit | undefined;
  readonly integrityCheck: ArtifactIntegrityCheck | undefined;
  readonly parseFailure: FormatTargetFailure | undefined;

  constructor(
    reason: "integrity",
    message: string,
    options: ArtifactReaderFailureOptions & {
      readonly integrityCheck: ArtifactIntegrityCheck;
    },
    details?: ArtifactIntegrityDetails,
  );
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

  retainPartialObservation(observation: AnalysisPartialObservation): this {
    this.partialObservation ??= observation;
    return this;
  }

  retainSecondaryFailure(failure: ArtifactReaderFailure): this {
    this.secondaryFailures = [...(this.secondaryFailures ?? []), failure];
    return this;
  }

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

export type ArtifactFixedLimit = FixedAllowance & {
  readonly limit: number;
  readonly unit: string;
};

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

export interface ArtifactFormatSite extends Omit<
  ArtifactReaderFailureOptions,
  "parseFailure"
> {
  readonly offset?: number;
  readonly field?: string;
}

export interface ArtifactTruncationSite extends ArtifactFormatSite {
  readonly availableBytes?: number;
  readonly requiredBytes?: number;
}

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

export const malformedArtifact = (
  format: string,
  detail: string,
  { offset, field, ...options }: ArtifactFormatSite = {},
): ArtifactReaderFailure =>
  artifactFormatFailure(
    { kind: "malformed", format, detail, ...located(offset, field) },
    options,
  );

export const malformedArtifactFor =
  (format: string, label: string) =>
  (detail: string, site?: ArtifactFormatSite): ArtifactReaderFailure =>
    malformedArtifact(format, `${label} is malformed: ${detail}`, site);

export const assertArtifactReadLength = (
  source: string,
  offset: number,
  expected: number,
  received: number,
): void => {
  if (received !== expected)
    throw new ArtifactReaderFailure(
      "integrity",
      `${source} read at byte offset ${String(offset)} returned ${String(received)} ${received === 1 ? "byte" : "bytes"} instead of ${String(expected)}.`,
      { integrityCheck: "read-coverage" },
    );
};

export const readFailureError = (
  failure: FormatTargetFailure | TargetFailureOf<"changed">,
): ArtifactReaderFailure | ParseFailureError<FormatTargetFailureKind> =>
  failure.kind === "changed"
    ? new ArtifactReaderFailure("integrity", failure.detail, {
        integrityCheck: "read-coverage",
      })
    : new ParseFailureError(failure);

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
      ...(availableBytes === undefined || requiredBytes === undefined
        ? {}
        : { extent: { availableBytes, requiredBytes } }),
    },
    options,
  );

export const artifactPrimaryCleanupLeases = (
  cause: unknown,
): readonly AnalysisCleanupLease[] | undefined =>
  cause instanceof ArtifactReaderFailure
    ? cause.cleanupLeases
    : cause instanceof AnalysisError && cause.cleanupIncomplete
      ? undefined
      : [];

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

import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import {
  readerIntegrityFailure,
  ArtifactFileCleanupFailure,
  artifactFileCancellationError,
  artifactFilePrimaryFacts,
  type ArtifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  withArtifactRegularFile,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
  readFailureError,
} from "../resources/index.js";
import {
  decodeLimit,
  malformedInput,
  parseFailureFromCause,
} from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { setImmediate as immediate } from "node:timers/promises";
import { isSelectedRegularFileError } from "../filesystem/RegularFile.js";
import {
  DEFAULT_DISPATCH_METADATA_INPUT_BYTES,
  DEFAULT_DISPATCH_METADATA_RECORDS,
  MAX_DISPATCH_METADATA_RECORDS,
  MAXIMUM_DISPATCH_METADATA_INPUT_BYTES,
  objcSwiftMetadataSchema,
  nativeDispatchMetadataResultSchema,
  type DispatchMetadataInputAdmission,
  type ObjcSwiftMetadata,
} from "../domain/native/objcSwiftMetadata.js";
import {
  isMachOFormat,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import {
  AnalysisArtifactChangedError,
  AnalysisAccessDeniedError,
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
  AnalysisTargetFailureError,
} from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE } from "./NativeMacOSProviderMetadata.js";
import { NATIVE_MACOS_PROVIDER_IDENTITY as IDENTITY } from "./NativeMacosProviderIdentity.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { EvidenceIntegrityError } from "../domain/evidenceErrors.js";
import { pushDispatchCoverage } from "./AppleDispatchCoverage.js";
import { parsePointerFixupsSteps } from "../domain/apple/appleMachoFixups.js";
import {
  BinaryFormatFailure,
  BinaryReader,
} from "../domain/binaryContainer.js";
import { parseMachoLayout } from "../domain/apple/appleMachoSelection.js";
import {
  selectMachoSlice,
  type AdmittedMachoSlice,
} from "../domain/apple/machoSliceSelection.js";
import { decodeObjcDispatchFacets } from "./AppleObjcDispatchFacets.js";
import {
  createSwiftRelativeReader,
  decodeSwiftDispatchFacets,
  type DispatchRecordBudget,
  type SwiftRelativeTargetLocation,
} from "./AppleSwiftDispatchFacets.js";
import { createSwiftClassVtableDecoder } from "./AppleSwiftVtables.js";
import {
  decodeSwiftNominalTypes,
  createSwiftContextReader,
  SWIFT_TYPE_RECORD_SECTIONS,
  type SwiftTypeRecord,
} from "./AppleSwiftNominalTypes.js";
import { inspectObjcClassImportBindings } from "./AppleObjcClassImportBindings.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

/**
 * Text characters one decode may hold or represent per requested record: the
 * most text an average record could carry under the earlier 4 KiB cap on each
 * metadata string.
 */
const METADATA_TEXT_CHARACTERS_PER_RECORD = 4096;

const metadataTextAllowance = (maxRecords: number) =>
  maxRecords * METADATA_TEXT_CHARACTERS_PER_RECORD;

/**
 * Characters of every string in `value`, counted until they pass `maximum`.
 * Rows that copy one name or encoding share it in memory, but serialization
 * writes each copy.
 */
const representedCharacters = (value: unknown, maximum: number): number => {
  let total = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0 && total <= maximum) {
    const next = pending.pop();
    if (typeof next === "string") total += next.length;
    else if (typeof next === "object" && next !== null)
      for (const child of Array.isArray(next) ? next : Object.values(next))
        pending.push(child);
  }
  return total;
};

/** Refuse a result whose text exceeds the allowance of the selected max_records. */
const representedTextExceeded = (
  maxRecords: number,
): AnalysisResourceConstraintError => {
  const allowance = metadataTextAllowance(maxRecords);
  return parseLimitConstraint(
    OPERATION,
    "memory",
    decodeLimit(
      "macho",
      `Apple static metadata would represent more than ${String(allowance)} characters of text, ${String(METADATA_TEXT_CHARACTERS_PER_RECORD)} per max_records of ${String(maxRecords)}.`,
      { name: "metadata_text_characters", maximum: allowance },
    ),
    {
      reportedLimitContext: {
        text_characters_per_record: METADATA_TEXT_CHARACTERS_PER_RECORD,
        max_records: maxRecords,
      },
      retryable: false,
      remediationAction:
        maxRecords < MAX_DISPATCH_METADATA_RECORDS
          ? `Retry with a larger max_records, at most ${String(MAX_DISPATCH_METADATA_RECORDS)}; each record allows ${String(METADATA_TEXT_CHARACTERS_PER_RECORD)} more characters.`
          : "The metadata text exceeds the largest selectable max_records; use a deep analysis provider for its Objective-C and Swift metadata.",
      // Only a larger max_records raises the allowance.
      ...(maxRecords < MAX_DISPATCH_METADATA_RECORDS
        ? {
            limit: {
              control_kind: "parameter",
              parameter: "max_records",
              effective_value: maxRecords,
              unit: "count",
              minimum: 1,
              maximum: MAX_DISPATCH_METADATA_RECORDS,
              default_value: DEFAULT_DISPATCH_METADATA_RECORDS,
              applies_at: "next_call",
            } as const,
          }
        : {}),
    },
  );
};

/** Decode validated little-endian 64-bit Apple Objective-C metadata without loading target code. */
export function* decodeAppleDispatchMetadataSteps(
  bytes: Buffer,
  maxRecords: number,
  provenance: { path: string; sha256: string },
  architecture = "arm64",
  objcClassImportAddresses?: readonly string[],
  objcClassImportAddressesComplete?: boolean,
  admittedSlice?: AdmittedMachoSlice,
): Generator<void, ObjcSwiftMetadata, void> {
  const selected = selectMachoSlice(bytes, {
    mode: "admitted",
    architecture,
    slice: admittedSlice,
  });
  if (!selected.ok) {
    if (selected.error.kind === "target")
      throw readFailureError(selected.error.failure);
    // Admission bound this architecture and slice to these exact bytes, so a
    // refusal is an inconsistency inside REA, not the caller's selection.
    throw new ProviderAdapterError(IDENTITY.id, OPERATION, {
      diagnostics: {
        target_path: provenance.path,
        refusal: selected.error.kind,
        reason: selected.error.message,
      },
    });
  }
  const layout = parseMachoLayout(bytes, selected.value);
  const { segments, sections, offset } = layout;
  const metadata = new BinaryReader(bytes, true, "macho");
  const fixups = yield* parsePointerFixupsSteps(
    bytes,
    layout.fixups,
    segments,
    layout.baseAddress,
  );
  const objcClassImports = inspectObjcClassImportBindings({
    bytes,
    layout,
    fixups,
    addresses: objcClassImportAddresses,
    addressesComplete: objcClassImportAddressesComplete,
    maxRecords,
  });
  const u32 = (address: bigint) => metadata.u32(offset(address, 4));
  const u64 = (address: bigint) => metadata.word(offset(address, 8), 64);
  const decodePointer = (address: bigint) =>
    fixups.decode(address, u64(address));
  /** In-image target of a raw or rebased pointer; a bind is not an address. */
  const pointer = (address: bigint) => {
    const decodedPointer = decodePointer(address);
    if (decodedPointer.kind === "rebase" || decodedPointer.kind === "raw")
      return decodedPointer.target;
    if (decodedPointer.kind === "bind") return 0n;
    // Preserve the on-disk observation for structural Objective-C metadata.
    // `raw` is not promoted to an authoritative fixup result: the shared
    // pointer-fixup coverage remains partial, and consumers that need to
    // distinguish null from an unresolved bind use resolvePointer directly.
    if (decodedPointer.kind === "unknown") return decodedPointer.raw;
    throw malformedInput("macho", decodedPointer.reason);
  };
  const bound = (address: bigint) => {
    const decodedPointer = decodePointer(address);
    return decodedPointer.kind === "bind" ? decodedPointer : undefined;
  };
  const location = (address: bigint) => ({
    address: `0x${address.toString(16)}`,
    file_offset: offset(address),
  });
  const targetLocation = (address: bigint): SwiftRelativeTargetLocation => {
    let fileOffset: number | null;
    try {
      fileOffset = offset(address);
    } catch (cause) {
      if (parseFailureFromCause(cause) === undefined) throw cause;
      fileOffset = null;
    }
    return { address: `0x${address.toString(16)}`, file_offset: fileOffset };
  };
  const evidence = (address: bigint, description: string) => [
    {
      kind: "binary_metadata" as const,
      description,
      location: location(address),
      artifact_path: provenance.path,
      artifact_sha256: provenance.sha256,
    },
  ];
  // Records that reference one string share its decoded value. Distinct
  // decoded text is charged here; the text the result represents, including
  // every row and reason that copies a name, is charged before it returns.
  const textAllowance = metadataTextAllowance(maxRecords);
  const strings = new Map<bigint, string>();
  let decodedCharacters = 0;
  const string = (address: bigint) => {
    const cached = strings.get(address);
    if (cached !== undefined) return cached;
    if (decodedCharacters <= textAllowance) {
      // A metadata C string owns every code point, including an initial U+FEFF.
      const value = decodeStrictUtf8(layout.readCString(address), "preserve");
      decodedCharacters += value.length;
      if (decodedCharacters <= textAllowance) {
        strings.set(address, value);
        return value;
      }
    }
    throw decodeLimit(
      "macho",
      `Distinct metadata strings exceed ${String(textAllowance)} characters (${String(METADATA_TEXT_CHARACTERS_PER_RECORD)} per max_records)${
        maxRecords < MAX_DISPATCH_METADATA_RECORDS
          ? `; retry with a larger max_records, at most ${String(MAX_DISPATCH_METADATA_RECORDS)}`
          : ""
      }`,
      { name: "metadata_string_characters", maximum: textAllowance },
    );
  };
  const result = objcSwiftMetadataSchema.parse({
    db_save_result: null,
    target_selection: {
      kind: "macho-selected-image-v1",
      container: layout.selectedImage.container,
      offset: layout.selectedImage.offset,
      byte_length: layout.selectedImage.byteLength,
      cpu_type: layout.selectedImage.cpuType,
      cpu_subtype: layout.selectedImage.cpuSubtype,
      container_table_sha256: layout.selectedImage.containerTableSha256,
    },
    ...(objcClassImportAddresses === undefined
      ? {}
      : {
          objc_class_import_bindings: objcClassImports.bindings,
          objc_class_import_binding_coverage: {
            facet: "objc_class_import_bindings",
            ...objcClassImports.coverage,
          },
        }),
  });
  let records = 0;
  const budget: DispatchRecordBudget = {
    truncated: false,
    isFull: () => records >= maxRecords,
    markTruncated: () => {
      budget.truncated = true;
    },
    admit: () => {
      if (records >= maxRecords) {
        budget.truncated = true;
        return false;
      }
      records++;
      return true;
    },
  };
  const readers = {
    u32,
    i32: (address: bigint) => metadata.i32(offset(address, 4)),
    u64,
    pointer,
    resolvePointer: decodePointer,
    bound,
    string,
    location,
    targetLocation,
    evidence,
    offset,
  };
  const {
    failures,
    categoryIssues,
    examined,
    categoriesExamined,
    objcListScanTruncated,
    objcClassListScanTruncated,
  } = decodeObjcDispatchFacets({
    sections,
    segments,
    readers,
    budget,
    maxListSlots: maxRecords,
    result,
  });
  const swiftRelative = createSwiftRelativeReader({
    readers,
    budget,
    result,
  });
  const contextReader = createSwiftContextReader({
    u32,
    string,
    relative: swiftRelative,
  });
  const swift = decodeSwiftDispatchFacets({
    contextReader,
    sections,
    segments,
    readers,
    relative: swiftRelative,
    budget,
    result,
  });
  const typeEntries: SwiftTypeRecord[] = [];
  for (const section of sections.filter(({ name }) =>
    SWIFT_TYPE_RECORD_SECTIONS.has(name),
  )) {
    if (section.size % 4 !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        "Misaligned Swift type section",
      );
    for (let index = 0; index < section.size / 4 && index < maxRecords; index++)
      typeEntries.push({
        address: section.address + BigInt(index * 4),
        section: section.name,
      });
    if (section.size / 4 > maxRecords) budget.truncated = true;
  }
  const admit = () => budget.admit();
  const executable = (address: bigint) =>
    segments.some(
      (segment) =>
        segment.executable &&
        address >= segment.address &&
        address < segment.address + segment.size,
    );
  const vtables = createSwiftClassVtableDecoder({
    result,
    readers: {
      u32,
      relative: swiftRelative,
      location,
      evidence,
      admit,
      executable,
    },
  });
  const declarations = decodeSwiftNominalTypes({
    contextReader,
    entries: typeEntries,
    result,
    visitor: vtables.visitor,
    readers: {
      u32,
      relative: swiftRelative,
      string,
      location,
      evidence,
      executable,
      admit,
    },
  });
  pushDispatchCoverage({
    result,
    failures,
    categoryIssues,
    examined,
    categoriesExamined,
    objcListScanTruncated,
    objcClassListScanTruncated,
    truncated: budget.truncated,
    fixups,
    declarations,
    vtables: vtables.facts(),
    swift,
  });
  if (representedCharacters(result, textAllowance) > textAllowance)
    throw representedTextExceeded(maxRecords);
  return result;
}

const OPERATION = "inspect_native_dispatch_metadata";
const MEBIBYTE = 1024 * 1024;
const bytesWithUnits = (bytes: number): string =>
  Number.isInteger(bytes / (MEBIBYTE * 1024))
    ? `${String(bytes)} bytes (${String(bytes / (MEBIBYTE * 1024))} GiB)`
    : Number.isInteger(bytes / MEBIBYTE)
      ? `${String(bytes)} bytes (${String(bytes / MEBIBYTE)} MiB)`
      : `${String(bytes)} bytes`;

/** Refuse a file larger than the effective budget, naming how to raise it if possible. */
const inputBudgetExceeded = (
  admission: Omit<DispatchMetadataInputAdmission, "retained_bytes">,
  observedBytes: number | null,
): AnalysisResourceConstraintError => {
  const budget = `${admission.source === "caller" ? "the selected max_input_bytes" : "the default input budget"} of ${bytesWithUnits(admission.maximum_bytes)}`;
  const observed =
    observedBytes === null ? "" : ` (${String(observedBytes)} bytes)`;
  const remediationAction =
    observedBytes === null
      ? "The file grew while it was read. Retry once the file is stable."
      : observedBytes <= MAXIMUM_DISPATCH_METADATA_INPUT_BYTES
        ? `Retry with max_input_bytes of at least ${String(observedBytes)}, at most ${bytesWithUnits(MAXIMUM_DISPATCH_METADATA_INPUT_BYTES)}; REA holds that many bytes in memory for the read.`
        : `The file exceeds the largest selectable budget of ${bytesWithUnits(MAXIMUM_DISPATCH_METADATA_INPUT_BYTES)}; use a deep analysis provider for its Objective-C and Swift metadata.`;
  return new AnalysisResourceConstraintError(
    OPERATION,
    "memory",
    `Apple static metadata input${observed} exceeds ${budget}.`,
    {
      input_bytes: admission.maximum_bytes,
      input_bytes_source: admission.source,
      maximum_selectable_input_bytes: MAXIMUM_DISPATCH_METADATA_INPUT_BYTES,
      ...(observedBytes === null
        ? {}
        : { observed_input_bytes: observedBytes }),
    },
    {
      retryable: false,
      remediationAction,
      // Only a larger selectable budget admits the file.
      ...(observedBytes !== null &&
      observedBytes <= MAXIMUM_DISPATCH_METADATA_INPUT_BYTES
        ? {
            limit: {
              control_kind: "parameter",
              parameter: "max_input_bytes",
              effective_value: admission.maximum_bytes,
              unit: "bytes",
              minimum: 1,
              maximum: MAXIMUM_DISPATCH_METADATA_INPUT_BYTES,
              default_value: DEFAULT_DISPATCH_METADATA_INPUT_BYTES,
              applies_at: "next_call",
            } as const,
          }
        : {}),
    },
  );
};

/** Optional per-read selections beyond the record budget. */
export interface AppleDispatchMetadataOptions {
  readonly signal?: AbortSignal | undefined;
  readonly objcClassImportAddresses?: readonly string[] | undefined;
  /** Whether the addresses cover every class-label row; omitted is unknown. */
  readonly objcClassImportAddressesComplete?: boolean | undefined;
  /** Caller-selected input budget; the default applies when omitted. */
  readonly maxInputBytes?: number | undefined;
}

/**
 * Read digest-verified target bytes under the effective input budget and
 * decode their static metadata. The caller's scope retains the target
 * descriptor when its final close fails.
 */
export const inspectAppleDispatchMetadata = async (
  target: BinaryTarget,
  maxRecords: number,
  resources: ArtifactResourceScope,
  options: AppleDispatchMetadataOptions = {},
) => {
  const { signal } = options;
  if (target.kind !== "executable" || !isMachOFormat(target.format))
    throw invariantViolation(
      "Apple dispatch metadata requires a Mach-O target",
    );
  const admission =
    options.maxInputBytes === undefined
      ? {
          maximum_bytes: DEFAULT_DISPATCH_METADATA_INPUT_BYTES,
          source: "default" as const,
        }
      : { maximum_bytes: options.maxInputBytes, source: "caller" as const };
  const maximumBytes = admission.maximum_bytes;
  // Called only after the caller's signal aborted.
  const cancelled = () => cancelledBy(OPERATION, carriedReason(signal?.reason));
  const { bytes, digest } = await withArtifactRegularFile(
    target.path,
    resources,
    signal,
    async ({ handle, initial: before }) => {
      if (before.size > maximumBytes)
        throw inputBudgetExceeded(admission, before.size);
      if (signal?.aborted) throw cancelled();
      const read = await readBoundedFileBytes(handle, maximumBytes, {
        signal,
        expectedSize: before.size,
        cancellationFailure: () => cancelled(),
      });
      if (read === undefined) throw inputBudgetExceeded(admission, null);
      const sha256 = sha256Hex(read);
      if (sha256 !== target.sha256)
        throw new EvidenceIntegrityError(
          "Apple metadata target digest changed after session binding",
        );
      return { bytes: read, digest: sha256 };
    },
    "reject",
  );
  const steps = decodeAppleDispatchMetadataSteps(
    bytes,
    maxRecords,
    { path: target.path, sha256: digest },
    target.architecture,
    options.objcClassImportAddresses,
    options.objcClassImportAddressesComplete,
    target.format === "mach-o-universal" ? target.universalSlice : undefined,
  );
  let next = steps.next();
  while (!next.done) {
    await immediate();
    if (signal?.aborted) throw cancelled();
    next = steps.next();
  }
  const envelope = nativeDispatchMetadataEnvelopeSchema.parse({
    target_sha256: target.sha256,
    target_architecture: target.architecture,
    provider: APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE.provider,
    analysis_profile_digest: APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE.digest,
    input_admission: { ...admission, retained_bytes: bytes.length },
  });
  return { ...envelope, result: next.value };
};

const nativeDispatchMetadataEnvelopeSchema =
  nativeDispatchMetadataResultSchema.omit({ result: true });

/** Translate the owned target read, keeping a failed close beside its physical outcome. */
export const appleDispatchMetadataFailure = (
  cause: unknown,
  path: string,
): AnalysisError => {
  if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined) {
    const physical =
      cause instanceof ArtifactFileCleanupFailure
        ? cause.fileCleanupFailure
        : undefined;
    const previous =
      physical?.outcome.kind === "failed"
        ? appleDispatchMetadataPrimaryFailure(
            artifactFilePrimaryFacts(cause),
            path,
          )
        : physical?.completionCancellation === undefined
          ? undefined
          : cancelledBy(
              OPERATION,
              carriedReason(physical.completionCancellation.reason),
            );
    const failure = new ProviderCleanupError(
      IDENTITY.id,
      cause.cleanup.resources,
      {
        reason: cause.cleanup.reason,
        previous_error:
          previous === undefined ? null : projectAnalysisError(previous),
      },
      { operation: OPERATION, cause, cleanupPrimary: previous },
    );
    bindArtifactFileCleanup(cause, failure);
    return failure;
  }
  return appleDispatchMetadataPrimaryFailure(
    artifactFilePrimaryFacts(cause),
    path,
  );
};

const appleDispatchMetadataPrimaryFailure = (
  { cause, origin }: ArtifactFilePrimaryFacts,
  path: string,
): AnalysisError => {
  if (origin === "owned-or-classified") {
    if (cause instanceof AnalysisError) return cause;
    // A recognized Mach-O class this reader cannot decode still holds metadata
    // another reader may recover.
    if (cause instanceof BinaryFormatFailure && cause.undecodedContent)
      return new AnalysisCapabilityUnavailableError(
        IDENTITY.id,
        OPERATION,
        cause.message,
        { cause },
      );
    if (cause instanceof BinaryFormatFailure)
      return new AnalysisTargetFailureError(OPERATION, path, cause.failure, {
        cause,
      });
    if (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
      return artifactFileCancellationError(OPERATION, cause);
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "unavailable"
    )
      return new AnalysisCapabilityUnavailableError(
        IDENTITY.id,
        OPERATION,
        cause.message,
        { cause },
      );
    if (cause instanceof ArtifactReaderFailure && cause.reason === "integrity")
      return readerIntegrityFailure(OPERATION, path, cause);
    if (cause instanceof ArtifactReaderFailure && cause.reason === "path")
      return new AnalysisArtifactChangedError(OPERATION, path, cause.message, {
        cause,
      });
  }
  const readCause =
    origin === "owned-or-classified" &&
    cause instanceof ArtifactReaderFailure &&
    cause.reason === "io"
      ? cause.cause
      : cause;
  if (
    readCause instanceof Error &&
    "code" in readCause &&
    (readCause.code === "EACCES" || readCause.code === "EPERM")
  )
    return new AnalysisAccessDeniedError(OPERATION, path, readCause.code, {
      cause,
    });
  // This path already belongs to the bound target; loss of readability is a
  // change to that artifact, rather than a new caller input-selection error.
  if (isSelectedRegularFileError(readCause))
    return new AnalysisArtifactChangedError(
      OPERATION,
      path,
      `Bound metadata target could not be read (${readCause.code}): ${path}`,
      { cause },
    );
  return new ProviderAdapterError(IDENTITY.id, OPERATION, {
    cause,
    diagnostics: {
      target_path: path,
      reason: errorMessage(cause),
    },
  });
};

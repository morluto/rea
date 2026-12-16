import { hexLiteral as hex } from "../domain/hexLiteral.js";
import { decodeLimit, parseFailureFromCause } from "../domain/parseFailure.js";
import {
  createSwiftContextReader,
  type SwiftContextReader,
} from "./AppleSwiftNominalTypes.js";
import type { ObjcSwiftMetadata } from "../domain/native/objcSwiftMetadata.js";
import type { PointerResolution } from "../domain/apple/appleMachoFixups.js";
import type { Segment, Section } from "../domain/apple/appleMachoSelection.js";
import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import {
  issue,
  type FacetDecodeFacts,
} from "../domain/apple/appleDispatchDecodeFacts.js";
import {
  decodeSwiftConformanceTypeReference,
  requiredSwiftRelativeTarget,
  swiftImportBinding as importBinding,
} from "./AppleSwiftConformanceTypeReference.js";
import { expectedAppleMetadataReadFailure } from "./AppleMetadataReadFailure.js";

/** Resolved file-backed metadata location from the Mach-O layout. */
export interface ResolvedMetadataLocation {
  address: string;
  file_offset: number;
}

/** Address fact for a relative target that may not map to file-backed bytes. */
export interface SwiftRelativeTargetLocation {
  address: string;
  file_offset: number | null;
}

/** Binary-metadata evidence produced by the Apple dispatch readers. */
export type BinaryMetadataEvidence = {
  kind: "binary_metadata";
  description: string;
  location: ResolvedMetadataLocation;
  artifact_path: string;
  artifact_sha256: string;
}[];

/**
 * Result row families whose retained bytes share one per-call allowance. The
 * keys are coverage facet names, so a stopped family names its own coverage.
 */
export const DISPATCH_REPRESENTATION_FAMILIES = [
  "objc_class_method_ivar_metadata",
  "binary_relative_pointers",
  "objc_properties_categories",
  "swift_conformances_static_witness_slots",
  "swift_declarations",
  "swift_class_vtable_descriptors",
  "objc_class_import_bindings",
] as const;
export type DispatchRepresentationFamily =
  (typeof DISPATCH_REPRESENTATION_FAMILIES)[number];

/** The coverage reason a stopped representation family gives. */
export const formatRepresentationStopReason = (
  allowanceBytes: number,
  maximumBytes: number,
): string =>
  `max_representation_bytes_reached (max_representation_bytes ${String(allowanceBytes)}; raise it, at most ${String(maximumBytes)})`;

/**
 * Fixed per-row estimate in bytes: structural keys, decode status and
 * address/offset spellings the reader does not measure per row.
 */
export const DISPATCH_ROW_OVERHEAD_BYTES = 320;

/**
 * Deterministic estimate of the bytes one row adds to the retained result:
 * its Evidence fields and the strings it copies, not its exact JSON. Rows
 * that share a decoded string still copy it into their own row, so every
 * copy is charged.
 */
export const estimateDispatchRowBytes = (
  evidence: ReadonlyArray<{
    readonly kind: string;
    readonly description: string;
    readonly location: { readonly address: string | null };
    readonly artifact_path: string | null;
    readonly artifact_sha256: string | null;
  }>,
  copiedStrings: readonly (string | null)[],
): number => {
  let total = DISPATCH_ROW_OVERHEAD_BYTES;
  for (const entry of evidence)
    total +=
      entry.kind.length +
      entry.description.length +
      (entry.location.address?.length ?? 0) +
      (entry.artifact_path?.length ?? 0) +
      (entry.artifact_sha256?.length ?? 0) +
      16;
  for (const text of copiedStrings)
    if (text !== null) total += Buffer.byteLength(text, "utf8") + 8;
  return total;
};

/** Shared admission budget for max_records truncation across decode facets. */
export interface DispatchRecordBudget {
  truncated: boolean;
  isFull(): boolean;
  markTruncated(): void;
  admit(): boolean;
  /**
   * Charges one row's estimated representation bytes within its family's
   * share of the per-call allowance. Returns false when the row would pass
   * the allowance and stops keeping rows of that family.
   */
  admitRepresentation(
    family: DispatchRepresentationFamily,
    estimatedBytes: number,
  ): boolean;
  /** Whether the family's next row already passed the representation allowance. */
  isRepresentationStopped(family: DispatchRepresentationFamily): boolean;
}

/** Field-owned Swift ABI pointer encodings used by the readers below. */
export type SwiftRelativeField =
  | "conformanceRecord"
  | "conformanceProtocol"
  | "protocolName"
  | "conformanceType"
  | "typeName"
  | "witnessTablePattern"
  | "typeMetadataRecord"
  | "contextParent"
  | "moduleName"
  | "typeAccessFunction"
  | "methodImplementation";

type SwiftRelativeFieldContract = {
  encoding: "direct" | "indirectable" | "taggedDirect" | "compactFunction";
  nullability: "nullable" | "nonnull";
};

/** Nullability and storage encoding follow the owning fields in Swift ABI. */
const relativeFieldContracts = {
  conformanceRecord: { encoding: "direct", nullability: "nonnull" },
  conformanceProtocol: {
    encoding: "indirectable",
    nullability: "nullable",
  },
  protocolName: { encoding: "direct", nullability: "nonnull" },
  conformanceType: { encoding: "direct", nullability: "nullable" },
  typeName: { encoding: "direct", nullability: "nonnull" },
  witnessTablePattern: { encoding: "direct", nullability: "nullable" },
  typeMetadataRecord: { encoding: "taggedDirect", nullability: "nonnull" },
  contextParent: { encoding: "indirectable", nullability: "nullable" },
  moduleName: { encoding: "direct", nullability: "nonnull" },
  typeAccessFunction: { encoding: "direct", nullability: "nullable" },
  methodImplementation: {
    encoding: "compactFunction",
    nullability: "nullable",
  },
} as const satisfies Record<SwiftRelativeField, SwiftRelativeFieldContract>;

/** Resolved address or a null encoding permitted by its Swift ABI field. */
export type SwiftRelativeTarget = bigint | null;
export type SwiftRelativeValue =
  | { readonly kind: "target"; readonly target: bigint }
  | { readonly kind: "null" }
  | {
      readonly kind: "binding";
      readonly binding: Extract<PointerResolution, { readonly kind: "bind" }>;
      readonly requestedAddress: bigint;
    }
  | { readonly kind: "unknown"; readonly reason: string };

/** Keep ABI null, unavailable values, and unresolved imports distinct. */
export const unresolvedSwiftRelativeReason = (
  value: Exclude<SwiftRelativeValue, { readonly kind: "target" }>,
  field: SwiftRelativeField,
): string => {
  if (value.kind === "null") return `Null Swift relative pointer for ${field}`;
  if (value.kind === "unknown") return value.reason;
  return `Swift relative pointer for ${field} has an unresolved external binding at ${hex(value.requestedAddress)}`;
};

interface SwiftProtocolFacts {
  readonly name: string | null;
  readonly readable: boolean;
  readonly reason: string | null;
}

const readSwiftProtocolFacts = (input: {
  readonly target: bigint | null;
  readonly contextReader: SwiftContextReader;
  readonly read: SwiftDispatchReaders;
}): SwiftProtocolFacts => {
  const { target, read } = input;
  if (target === null)
    return {
      name: null,
      readable: false,
      reason: "Protocol descriptor target is unresolved",
    };
  let descriptorKind: number;
  try {
    descriptorKind = read.u32(target) & 31;
  } catch (cause) {
    const reason = expectedAppleMetadataReadFailure(cause);
    if (reason === null) throw cause;
    return { name: null, readable: false, reason };
  }
  if (descriptorKind !== 3)
    return {
      name: null,
      readable: false,
      reason: "Unsupported Swift protocol descriptor kind",
    };
  try {
    const name = input.contextReader.protocolName(target);
    const context = input.contextReader.contextOf(target);
    return {
      name: context.path ?? name,
      readable: true,
      reason: context.reason,
    };
  } catch (cause) {
    const reason = expectedAppleMetadataReadFailure(cause);
    if (reason === null) throw cause;
    return { name: null, readable: false, reason };
  }
};

const readWitnessConformanceHeader = (
  read: SwiftDispatchReaders,
  witness: bigint,
  descriptor: bigint,
): string | null => {
  try {
    const header = read.resolvePointer(witness);
    if (header.kind !== "raw" && header.kind !== "rebase")
      return header.kind === "unknown" || header.kind === "unsupported"
        ? header.reason
        : "Witness-table conformance header is an external binding";
    return header.target === descriptor
      ? null
      : "Witness-table conformance header is unresolved or encoded";
  } catch (cause) {
    const reason = expectedAppleMetadataReadFailure(cause);
    if (reason === null) throw cause;
    return reason;
  }
};

/** Byte readers for Swift relative-pointer and conformance decode facets. */
export interface SwiftDispatchReaders {
  u32(address: bigint): number;
  i32(address: bigint): number;
  pointer(address: bigint): bigint;
  resolvePointer(address: bigint): PointerResolution;
  string(address: bigint): string;
  location(address: bigint): ResolvedMetadataLocation;
  targetLocation(address: bigint): SwiftRelativeTargetLocation;
  evidence(address: bigint, description: string): BinaryMetadataEvidence;
  offset(address: bigint, size?: number): number;
}

const decoded = { status: "decoded" as const, reason: null };

/**
 * Conformance flags admitted for static witness table decoding:
 * - Type-reference kind: bits 3..5 (0x38)
 * - Retroactive conformance: bit 6 (0x40)
 *
 * Conditional requirements (bits 8..15), generic witness tables (bit 17),
 * and resilient witness flags (bit 16) remain unadmitted.
 */
const SWIFT_STATIC_WITNESS_FLAGS_MASK = 0x78;
/** Create a Swift ABI signed-relative pointer decoder that records relative_pointers. */
export const createSwiftRelativeReader = (input: {
  readers: SwiftDispatchReaders;
  budget: DispatchRecordBudget;
  result: ObjcSwiftMetadata;
}) => {
  const { readers: read, budget, result } = input;
  return (field: bigint, kind: SwiftRelativeField): SwiftRelativeValue => {
    const contract = relativeFieldContracts[kind];
    const indirectable = contract.encoding === "indirectable";
    const taggedDirect = contract.encoding === "taggedDirect";
    const nullable = contract.nullability === "nullable";
    const displacement = read.i32(field);
    const encodingTag = taggedDirect ? displacement & 3 : undefined;
    if (encodingTag !== undefined && encodingTag !== 0) {
      const reason = `Unsupported Swift type metadata record tag ${encodingTag}`;
      if (budget.admit()) {
        const evidence = read.evidence(
          field,
          "Swift ABI tagged type metadata record",
        );
        if (
          budget.admitRepresentation(
            "binary_relative_pointers",
            estimateDispatchRowBytes(evidence, []),
          )
        )
          result.relative_pointers.push({
            field: read.location(field),
            target: { address: null, file_offset: null },
            displacement,
            indirectable,
            indirect: false,
            encoding_tag: encodingTag,
            decode: { status: "unsupported", reason },
            evidence,
          });
      }
      return { kind: "unknown", reason };
    }
    const indirect = indirectable && (displacement & 1) !== 0;
    let target: SwiftRelativeTarget =
      nullable && displacement === 0
        ? null
        : field +
          BigInt(
            taggedDirect
              ? displacement & ~3
              : indirectable
                ? displacement & ~1
                : displacement,
          );
    let fileOffset: number | null = null;
    let reason: string | null = null;
    const unknownIndirect = (reason: string): SwiftRelativeValue => {
      if (budget.admit()) {
        const evidence = read.evidence(
          field,
          "Swift ABI indirect relative pointer",
        );
        if (
          budget.admitRepresentation(
            "binary_relative_pointers",
            estimateDispatchRowBytes(evidence, []),
          )
        )
          result.relative_pointers.push({
            field: read.location(field),
            target: { address: null, file_offset: null },
            displacement,
            indirectable,
            indirect,
            decode: { status: "partial", reason },
            evidence,
          });
      }
      return { kind: "unknown", reason };
    };
    try {
      if (indirect && target !== null) {
        let pointer: PointerResolution;
        try {
          pointer = read.resolvePointer(target);
        } catch (cause) {
          const failure = expectedAppleMetadataReadFailure(cause);
          if (failure === null) throw cause;
          return unknownIndirect(failure);
        }
        if (pointer.kind === "bind") {
          if (budget.admit()) {
            const evidence = read.evidence(
              field,
              "Swift ABI indirect relative pointer and Mach-O import binding",
            );
            if (
              budget.admitRepresentation(
                "binary_relative_pointers",
                estimateDispatchRowBytes(evidence, [
                  pointer.symbol,
                  pointer.library,
                ]),
              )
            )
              result.relative_pointers.push({
                field: read.location(field),
                target: { address: null, file_offset: null },
                displacement,
                indirectable,
                indirect,
                binding: importBinding(target, pointer),
                decode: {
                  status: "partial",
                  reason: "External pointer binding",
                },
                evidence,
              });
          }
          return {
            kind: "binding",
            binding: pointer,
            requestedAddress: target,
          };
        }
        if (pointer.kind === "unknown" || pointer.kind === "unsupported") {
          return unknownIndirect(pointer.reason);
        }
        const indirectTarget = pointer.target;
        target =
          pointer.kind === "raw" && indirectTarget === 0n
            ? null
            : indirectTarget;
      }
      if (target !== null) fileOffset = read.offset(target);
    } catch (cause) {
      reason = expectedAppleMetadataReadFailure(cause);
      if (reason === null) throw cause;
    }
    if (budget.admit()) {
      const targetAddress = target === null ? null : hex(target);
      const evidence = read.evidence(
        field,
        "Swift ABI signed-relative metadata pointer",
      );
      if (
        budget.admitRepresentation(
          "binary_relative_pointers",
          estimateDispatchRowBytes(evidence, [targetAddress]),
        )
      )
        result.relative_pointers.push({
          field: read.location(field),
          target: {
            address: targetAddress,
            file_offset: fileOffset,
          },
          displacement,
          indirectable,
          indirect,
          ...(encodingTag === undefined ? {} : { encoding_tag: encodingTag }),
          decode: reason === null ? decoded : { status: "partial", reason },
          evidence,
        });
    }
    return target === null ? { kind: "null" } : { kind: "target", target };
  };
};

/** Decode `__swift5_proto` conformances and static witness slots into `result`. */
export const decodeSwiftDispatchFacets = (input: {
  contextReader?: SwiftContextReader;
  sections: readonly Section[];
  segments: readonly Segment[];
  readers: SwiftDispatchReaders;
  relative: (field: bigint, kind: SwiftRelativeField) => SwiftRelativeValue;
  budget: DispatchRecordBudget;
  result: ObjcSwiftMetadata;
}): FacetDecodeFacts => {
  const { sections, segments, readers: read, relative, budget, result } = input;
  const contextReader =
    input.contextReader ?? createSwiftContextReader({ ...read, relative });
  const issues = [] as ReturnType<typeof issue>[];
  let swiftExamined = 0;
  let decodedRecords = 0;
  for (const section of sections.filter(
    ({ name }) => name === "__swift5_proto",
  )) {
    if (section.size % 4 !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        "Misaligned Swift conformance section",
      );
    for (let index = 0; index < section.size / 4; index++) {
      if (!budget.admit()) break;
      swiftExamined++;
      const field = section.address + BigInt(index * 4);
      try {
        const descriptor = requiredSwiftRelativeTarget(
          relative,
          field,
          "conformanceRecord",
          unresolvedSwiftRelativeReason,
        );
        const flags = read.u32(descriptor + 12n);
        const protocolValue = relative(descriptor, "conformanceProtocol");
        const protocol =
          protocolValue.kind === "target" ? protocolValue.target : null;
        const unresolvedProtocolReason =
          protocolValue.kind === "unknown" || protocolValue.kind === "binding"
            ? unresolvedSwiftRelativeReason(
                protocolValue,
                "conformanceProtocol",
              )
            : null;
        const protocolFacts = readSwiftProtocolFacts({
          target: protocol,
          contextReader,
          read,
        });
        const protocolName = protocolFacts.name;
        const protocolBinding =
          protocolValue.kind === "binding"
            ? importBinding(
                protocolValue.requestedAddress,
                protocolValue.binding,
              )
            : null;
        const typeReference = decodeSwiftConformanceTypeReference({
          descriptor,
          flags,
          read,
          contextReader,
          relative,
          unresolvedReason: unresolvedSwiftRelativeReason,
        });
        const witnessValue = relative(descriptor + 8n, "witnessTablePattern");
        const witness =
          witnessValue.kind === "target" ? witnessValue.target : null;
        const unresolvedWitnessReason =
          witnessValue.kind === "unknown" || witnessValue.kind === "binding"
            ? unresolvedSwiftRelativeReason(witnessValue, "witnessTablePattern")
            : null;
        let staticWitness =
          witness !== null &&
          protocol !== null &&
          protocolFacts.readable &&
          typeReference.staticWitnessIdentity &&
          (flags & ~SWIFT_STATIC_WITNESS_FLAGS_MASK) === 0;
        staticWitness &&=
          typeReference.kind === 2 || typeReference.generic === false;
        let witnessReason: string | null = staticWitness
          ? null
          : (unresolvedProtocolReason ??
            protocolFacts.reason ??
            typeReference.reason ??
            unresolvedWitnessReason ??
            (protocolBinding !== null || typeReference.binding !== null
              ? "Conformance references an external Mach-O binding"
              : "Conditional, generic, resilient or missing static witness table is not decoded"));
        if (staticWitness && witness !== null) {
          witnessReason = readWitnessConformanceHeader(
            read,
            witness,
            descriptor,
          );
        }
        const conformanceReason =
          witnessReason ?? typeReference.reason ?? protocolFacts.reason;
        const conformanceDecode =
          conformanceReason === null
            ? { status: "decoded" as const, reason: null }
            : { status: "partial" as const, reason: conformanceReason };
        const conformanceEvidence = read.evidence(
          descriptor,
          "Swift protocol conformance descriptor, type reference and protocol name",
        );
        if (
          !budget.admitRepresentation(
            "swift_conformances_static_witness_slots",
            estimateDispatchRowBytes(conformanceEvidence, [
              typeReference.name,
              protocolName,
              typeReference.module,
              typeReference.binding?.symbol ?? null,
              typeReference.binding?.library ?? null,
              protocolBinding?.symbol ?? null,
              protocolBinding?.library ?? null,
            ]),
          )
        )
          break;
        if (witnessReason === null && conformanceReason !== null)
          issues.push(
            issue(
              "swift_conformances_static_witness_slots",
              "conformance_identity_partial",
              conformanceReason,
              hex(descriptor),
            ),
          );
        result.swift_conformances.push({
          type_name: typeReference.name,
          type_reference_kind: typeReference.kind,
          type_reference_target:
            typeReference.target === null
              ? { address: null, file_offset: null }
              : read.targetLocation(typeReference.target),
          type_binding: typeReference.binding,
          protocol_name: protocolName,
          ...(protocol === null
            ? {}
            : { protocol_target: read.targetLocation(protocol) }),
          protocol_binding: protocolBinding,
          module: typeReference.module,
          witness_table:
            witness === null
              ? { address: null, file_offset: null }
              : read.targetLocation(witness),
          location: read.location(descriptor),
          decode: conformanceDecode,
          evidence: conformanceEvidence,
        });
        if (conformanceDecode.status === "decoded") decodedRecords++;
        if (
          witnessReason !== null ||
          witness === null ||
          typeReference.name === null ||
          protocolName === null ||
          !protocolFacts.readable
        ) {
          const reason =
            witnessReason ??
            typeReference.reason ??
            "Missing static witness table is not decoded";
          issues.push(
            issue(
              "swift_conformances_static_witness_slots",
              "conformance_decode_partial",
              reason,
              hex(descriptor),
            ),
          );
          continue;
        }
        const count = read.u32(protocol! + 16n);
        const signatureCount = read.u32(protocol! + 12n);
        if (count > 20_000 || signatureCount > 20_000)
          throw decodeLimit(
            "macho",
            "Swift witness requirement count exceeds 20000",
            { name: "swift_witness_requirements", maximum: 20_000 },
          );
        for (let slot = 0; slot < count; slot++) {
          if (!budget.admit()) break;
          const entry = witness + BigInt((slot + 1) * 8);
          try {
            const implementationResolution = read.resolvePointer(entry);
            const implementation =
              implementationResolution.kind === "raw" ||
              implementationResolution.kind === "rebase"
                ? implementationResolution.target
                : null;
            const requirementFlags = read.u32(
              protocol! + 24n + BigInt(signatureCount * 12 + slot * 8),
            );
            const kind = requirementFlags & 15;
            const synchronousFunction =
              kind >= 1 && kind <= 4 && (requirementFlags & 0x20) === 0;
            const executable =
              implementation !== null &&
              synchronousFunction &&
              segments.some(
                (segment) =>
                  segment.executable &&
                  implementation >= segment.address &&
                  implementation < segment.address + segment.size,
              );
            const slotDecode = executable
              ? { status: "decoded" as const, reason: null }
              : {
                  status: "partial" as const,
                  reason:
                    implementationResolution.kind === "bind"
                      ? "Witness implementation is an external Mach-O binding"
                      : implementationResolution.kind === "unknown" ||
                          implementationResolution.kind === "unsupported"
                        ? implementationResolution.reason
                        : "Witness slot is non-function, async, nil, external, authenticated or encoded; implementation target is unresolved",
                };
            const slotOwner = `${typeReference.name}: ${protocolName}`;
            const slotImplementationAddress = executable
              ? hex(implementation)
              : null;
            const slotEvidence = read.evidence(
              entry,
              "Static Swift witness slot, indexed after the conformance-descriptor header",
            );
            if (
              !budget.admitRepresentation(
                "swift_conformances_static_witness_slots",
                estimateDispatchRowBytes(slotEvidence, [
                  slotOwner,
                  slotImplementationAddress,
                  implementationResolution.kind === "bind"
                    ? implementationResolution.symbol
                    : null,
                  implementationResolution.kind === "bind"
                    ? implementationResolution.library
                    : null,
                ]),
              )
            )
              break;
            result.swift_dispatch_slots.push({
              owner: slotOwner,
              table_kind: "witness_table",
              slot_index: slot + 1,
              requirement: null,
              implementation: null,
              implementation_address: slotImplementationAddress,
              ...(implementationResolution.kind === "bind"
                ? {
                    implementation_binding: importBinding(
                      entry,
                      implementationResolution,
                    ),
                  }
                : {}),
              thunk_address: null,
              location: read.location(entry),
              decode: slotDecode,
              evidence: slotEvidence,
            });
            if (slotDecode.status !== "decoded")
              issues.push(
                issue(
                  "swift_conformances_static_witness_slots",
                  "witness_slot_unresolved",
                  slotDecode.reason,
                  hex(entry),
                ),
              );
          } catch (cause) {
            const failure = parseFailureFromCause(cause);
            if (failure === undefined) throw cause;
            issues.push(
              issue(
                "swift_conformances_static_witness_slots",
                "witness_slot_unresolved",
                failure.message,
                hex(entry),
              ),
            );
            break;
          }
        }
      } catch (cause) {
        const message = expectedAppleMetadataReadFailure(cause);
        if (message === null) throw cause;
        issues.push(
          issue(
            "swift_conformances_static_witness_slots",
            "conformance_decode_failed",
            message,
            hex(field),
          ),
        );
      }
    }
  }
  return {
    facet: "swift_conformances_static_witness_slots",
    examined: swiftExamined,
    decoded: decodedRecords,
    exhaustive: !budget.truncated && issues.length === 0,
    issues,
  };
};

import {
  MAX_DISPATCH_METADATA_RECORDS,
  type ObjcSwiftMetadata,
} from "../domain/native/objcSwiftMetadata.js";
import type { PointerFixups } from "../domain/apple/appleMachoFixups.js";
import type {
  DecodeIssue,
  FacetDecodeFacts,
} from "../domain/apple/appleDispatchDecodeFacts.js";
import type { ObjcClassListScan } from "./AppleObjcDispatchFacets.js";
import type { CategoryProtocolDiscovery } from "./AppleObjcCategories.js";

const describeFixups = (fixups: PointerFixups): string => {
  const descriptions: string[] = [];
  if (fixups.unreadRebaseBytes > 0)
    descriptions.push(
      `LC_DYLD_INFO rebase opcodes were not decoded (${fixups.unreadRebaseBytes} bytes)`,
    );
  if (fixups.kind === "chained")
    descriptions.push(
      `chained fixups: ${fixups.formats.join(", ") || "no fixup segments"}`,
    );
  if (fixups.legacyRebaseStreams > 0)
    descriptions.push("LC_DYLD_INFO rebase opcodes");
  if (fixups.legacyBindStreams > 0)
    descriptions.push("LC_DYLD_INFO bind opcodes");
  return descriptions.length === 0
    ? "no fixup load commands"
    : descriptions.join("; ");
};

/** Metadata families that each spend their own max_records allowance. */
export type DispatchFamily =
  /** Class and metaclass objects reached from the class list. */
  | "objcClassObjects"
  /** Protocols, and the methods, ivars and properties of classes and protocols. */
  | "objcMembers"
  | "objcCategories"
  | "relativePointers"
  | "swiftConformances"
  | "swiftDeclarations"
  | "swiftVtables";

/** How to recover the rest of a family the allowance stopped. */
const recordLimitRecovery = (maxRecords: number): string =>
  maxRecords < MAX_DISPATCH_METADATA_RECORDS
    ? `retry with a larger max_records, at most ${String(MAX_DISPATCH_METADATA_RECORDS)}, for the rest`
    : `${String(MAX_DISPATCH_METADATA_RECORDS)} is the largest max_records, so the rest is not decoded`;

/** Coverage reason for a family stopped by its allowance, naming the control. */
const recordLimitReason = (maxRecords: number): string =>
  `max_records_reached: this family stopped at max_records ${String(maxRecords)}; ${recordLimitRecovery(maxRecords)}`;

/** Append the per-facet coverage of one Apple dispatch metadata decode. */
export const pushDispatchCoverage = (input: {
  readonly result: ObjcSwiftMetadata;
  readonly failures: readonly string[];
  readonly categoryIssues: readonly DecodeIssue[];
  readonly examined: number;
  readonly categoriesExamined: number;
  /** Category adopted-protocol lists the allowance stopped or that were not read. */
  readonly categoryProtocolDiscovery: CategoryProtocolDiscovery;
  readonly maxRecords: number;
  /** Whether each family's own allowance stopped its decoding. */
  readonly families: Readonly<
    Record<DispatchFamily, { readonly truncated: boolean }>
  >;
  readonly objcListScanTruncated: boolean;
  readonly objcClassListScanTruncated: boolean;
  readonly classList: ObjcClassListScan;
  /** Objective-C owners whose decoding stopped part way. */
  readonly unreadOwners: readonly string[];
  /** Class and protocol lists whose records are not all backed by file bytes. */
  readonly unbackedOwnerLists: readonly string[];
  readonly fixups: PointerFixups;
  readonly declarations: FacetDecodeFacts;
  readonly vtables: FacetDecodeFacts;
  readonly swift: FacetDecodeFacts;
}): void => {
  const {
    result,
    failures,
    categoryIssues,
    examined,
    categoriesExamined,
    categoryProtocolDiscovery,
    maxRecords,
    families,
    objcListScanTruncated,
    objcClassListScanTruncated,
    classList,
    unreadOwners,
    unbackedOwnerLists,
    fixups,
    declarations,
    vtables,
    swift,
  } = input;
  const limit = recordLimitReason(maxRecords);
  // Which classes the image lists, apart from how fully each one decoded.
  const classListReasons = [
    ...(classList.truncated ? [limit] : []),
    ...(classList.unread > 0
      ? [`class_objects_unreadable: ${String(classList.unread)}`]
      : []),
    ...classList.unbacked,
    ...(classList.unresolved > 0
      ? [`class_list_slots_unresolved: ${String(classList.unresolved)}`]
      : []),
  ];
  // Classes read only through unresolved slots are counted as unresolved,
  // and a listed object whose role is unknown is not counted as a class.
  let listedClasses = 0;
  let listedRolesUnknown = 0;
  for (const { is_meta_class, list_membership } of result.objc_classes) {
    if (is_meta_class === false && list_membership !== "unresolved")
      listedClasses++;
    if (is_meta_class === null && list_membership === "established")
      listedRolesUnknown++;
  }
  if (listedRolesUnknown > 0)
    classListReasons.push(`class_roles_unknown: ${String(listedRolesUnknown)}`);
  result.coverage.push({
    facet: "objc_class_list",
    status: classListReasons.length > 0 ? "partial" : "complete",
    reason: classListReasons.join("; ") || null,
    examined: classList.examined,
    decoded: listedClasses,
  });
  // Class properties are read with their classes, so a class list that
  // stopped early also leaves property coverage incomplete.
  const classesTruncated =
    families.objcClassObjects.truncated ||
    families.objcMembers.truncated ||
    objcClassListScanTruncated;
  const categoriesTruncated =
    classesTruncated || families.objcCategories.truncated;
  // Unvisited types also leave their vtables unvisited.
  const vtablesTruncated =
    families.swiftVtables.truncated || families.swiftDeclarations.truncated;
  // Relative pointers are recorded while their owners decode, so any
  // stopped owner leaves pointers unrecorded too.
  const relativePointersTruncated =
    families.relativePointers.truncated ||
    categoriesTruncated ||
    families.swiftConformances.truncated ||
    vtablesTruncated;
  const classRecords: string[] = [];
  let decodedClasses = 0;
  for (const record of result.objc_classes) {
    if (record.decode?.status === "decoded") decodedClasses++;
    else
      classRecords.push(
        `class ${record.name}: ${record.decode?.reason ?? record.decode?.status ?? "decode_status_missing"}`,
      );
  }
  for (const record of result.objc_protocol_records) {
    if (record.decode.status !== "decoded")
      classRecords.push(
        `protocol ${record.name}: ${record.decode.reason ?? record.decode.status}`,
      );
  }
  const categoryMethodReasons: string[] = [];
  for (const record of result.objc_dispatch_implementations) {
    if (record.decode.status === "decoded") continue;
    if (record.category === undefined)
      classRecords.push(
        `method ${record.class_name} ${record.method_type} ${record.selector}: ${record.decode.reason ?? record.decode.status}`,
      );
    else
      categoryMethodReasons.push(
        `category method ${record.category} ${record.class_name} ${record.method_type} ${record.selector}: ${record.decode.reason ?? record.decode.status}`,
      );
  }
  for (const record of result.objc_ivars) {
    if (record.decode.status !== "decoded")
      classRecords.push(
        `ivar ${record.class_name}.${record.name}: ${record.decode.reason ?? record.decode.status}`,
      );
  }
  const classReasons = [
    ...failures,
    ...classRecords,
    ...(families.objcClassObjects.truncated ||
    families.objcMembers.truncated ||
    objcListScanTruncated
      ? [limit]
      : []),
    // A protocol adopted only by an unread category list was never visited.
    ...(categoryProtocolDiscovery.allowanceStopped
      ? [
          `max_records_reached: category protocol discovery stopped at max_records ${String(maxRecords)}; ${recordLimitRecovery(maxRecords)}`,
        ]
      : []),
    ...categoryProtocolDiscovery.unread.map(
      (reason) => `category_protocols_unread: ${reason}`,
    ),
  ];
  result.coverage.push({
    facet: "objc_class_method_ivar_metadata",
    status: classReasons.length > 0 ? "partial" : "complete",
    reason: classReasons.join("; ") || null,
    examined,
    decoded: decodedClasses,
  });
  let decodedRelativePointers = 0;
  for (const item of result.relative_pointers) {
    if (item.decode.status === "decoded") decodedRelativePointers++;
  }
  const hasUnresolvedRelativePointers =
    decodedRelativePointers < result.relative_pointers.length;
  // An unbacked owner list, or an owner whose decoding stopped part way,
  // leaves relative pointers it holds unrecorded.
  const unvisitedPointerOwners = new Set([
    ...unbackedOwnerLists,
    ...unreadOwners.map((reason) => `relative_pointer_owner_unread: ${reason}`),
    ...[
      ...categoryIssues,
      ...swift.issues,
      ...declarations.issues,
      ...vtables.issues,
    ]
      .filter(({ code }) => POINTER_OWNER_GAPS.has(code))
      .map(formatIssue),
  ]);
  const relativePointerReasons = [
    ...(relativePointersTruncated ? [limit] : []),
    ...unvisitedPointerOwners,
    ...(hasUnresolvedRelativePointers
      ? ["relative_pointer_targets_unresolved"]
      : []),
  ];
  result.coverage.push({
    facet: "binary_relative_pointers",
    status: relativePointerReasons.length > 0 ? "partial" : "complete",
    reason: relativePointerReasons.join("; ") || null,
    examined: result.relative_pointers.length,
    decoded: decodedRelativePointers,
  });
  let decodedCategories = 0;
  for (const { decode } of result.objc_categories) {
    if (decode.status === "decoded") decodedCategories++;
  }
  const hasUnresolvedCategories =
    decodedCategories < result.objc_categories.length;
  const categoryFailures = categoryIssues.map(
    ({ code, location, message }) =>
      `${code}${location === undefined ? "" : ` at ${location}`}: ${message}`,
  );
  result.coverage.push({
    facet: "objc_properties_categories",
    status:
      categoriesTruncated ||
      // Properties of classes in an unbacked class-list tail were not read.
      classList.unbacked.length > 0 ||
      categoryFailures.length > 0 ||
      hasUnresolvedCategories ||
      categoryMethodReasons.length > 0
        ? "partial"
        : "complete",
    reason:
      [
        ...classList.unbacked,
        ...categoryFailures,
        ...categoryMethodReasons,
        ...(categoriesTruncated ? [limit] : []),
      ].join("; ") || null,
    examined: categoriesExamined,
    decoded: decodedCategories,
  });
  const fixupReason = [
    describeFixups(fixups),
    ...fixups.issues.map(
      ({ code, location, message }) =>
        `${code}${location === undefined ? "" : ` at ${location}`}: ${message}`,
    ),
  ]
    .filter((line) => line.length > 0)
    .join("; ");
  result.coverage.push({
    facet: "pointer_fixups",
    status:
      fixups.issues.length > 0 || fixups.unreadRebaseBytes > 0
        ? "partial"
        : fixups.examined === 0
          ? "unsupported"
          : "complete",
    reason: fixupReason.length > 0 ? fixupReason : null,
    examined: fixups.examined,
    decoded: fixups.decoded,
  });
  result.coverage.push({
    facet: "swift_generic_resilient_witnesses_overrides_async_coroutines",
    status: "unsupported",
    reason:
      "This reader admits Swift nominal type declarations, simple conformance/static witness records and non-generic, non-resilient class vtables; generic/resilient tables and other Swift metadata families are not decoded",
    examined: 0,
    decoded: 0,
  });
  let hasUnresolvedWitnessSlot = false;
  let hasUnresolvedVtableSlot = false;
  for (const { table_kind, decode } of result.swift_dispatch_slots) {
    if (decode.status === "decoded") continue;
    if (table_kind === "witness_table") hasUnresolvedWitnessSlot = true;
    else if (table_kind === "class_vtable") hasUnresolvedVtableSlot = true;
    if (hasUnresolvedWitnessSlot && hasUnresolvedVtableSlot) break;
  }
  const hasUnresolvedSwiftConformance =
    hasUnresolvedWitnessSlot ||
    result.swift_conformances.some(({ decode }) => decode.status !== "decoded");
  result.coverage.push({
    facet: "swift_conformances_static_witness_slots",
    status:
      swift.exhaustive &&
      !families.swiftConformances.truncated &&
      !hasUnresolvedSwiftConformance
        ? "complete"
        : "partial",
    reason:
      [
        ...swift.issues.map(formatIssue),
        ...(families.swiftConformances.truncated ? [limit] : []),
        ...(hasUnresolvedSwiftConformance ? ["swift_records_unresolved"] : []),
      ].join("; ") || null,
    examined: swift.examined,
    decoded: swift.decoded,
  });
  result.coverage.push({
    facet: "swift_declarations",
    status:
      declarations.exhaustive && !families.swiftDeclarations.truncated
        ? "complete"
        : "partial",
    reason:
      [
        ...declarations.issues.map(formatIssue),
        ...(families.swiftDeclarations.truncated ? [limit] : []),
      ].join("; ") || null,
    examined: declarations.examined,
    decoded: declarations.decoded,
  });
  result.coverage.push({
    facet: "swift_class_vtable_descriptors",
    status:
      vtables.exhaustive && !vtablesTruncated && !hasUnresolvedVtableSlot
        ? "complete"
        : "partial",
    reason:
      [
        ...vtables.issues.map(formatIssue),
        ...(vtablesTruncated ? [limit] : []),
        ...(hasUnresolvedVtableSlot
          ? ["vtable_implementations_unresolved"]
          : []),
      ].join("; ") || null,
    examined: vtables.examined,
    decoded: vtables.decoded,
  });
};

/** Issue codes for owners whose relative pointers were not all visited. */
const POINTER_OWNER_GAPS: ReadonlySet<string> = new Set([
  "section_unbacked",
  "category_decode_failed",
  "conformance_decode_failed",
  "type_decode_failed",
  "vtable_decode_failed",
]);

const formatIssue = ({ code, location, message }: DecodeIssue): string =>
  `${code}${location === undefined ? "" : ` at ${location}`}: ${message}`;

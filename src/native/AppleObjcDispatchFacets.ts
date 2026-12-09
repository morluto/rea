import { expectedAppleMetadataReadFailure } from "./AppleMetadataReadFailure.js";
import { malformedInput, unsupportedInput } from "../domain/parseFailure.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  projectObjcClassMethods,
  type ObjcListMembership,
  type ObjcSwiftMetadata,
} from "../domain/native/objcSwiftMetadata.js";
import type { PointerResolution } from "../domain/apple/appleMachoFixups.js";
import {
  sectionRecordSpan,
  type Segment,
  type Section,
} from "../domain/apple/appleMachoSelection.js";
import {
  boundClassName,
  decodeObjcCategories,
  type CategoryScan,
} from "./AppleObjcCategories.js";
import { readObjcPropertiesOf } from "./AppleObjcProperties.js";
import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import type { DecodeIssue } from "../domain/apple/appleDispatchDecodeFacts.js";
import { createObjcProtocolReader } from "./AppleObjcProtocols.js";
import type {
  BinaryMetadataEvidence,
  DispatchRecordBudget,
  ResolvedMetadataLocation,
} from "./AppleSwiftDispatchFacets.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** Byte readers shared by Objective-C class/method/ivar decode facets. */
export interface ObjcDispatchReaders {
  u32(address: bigint): number;
  /** Plain 64-bit data, never a fixup. */
  u64(address: bigint): bigint;
  i32(address: bigint): number;
  pointer(address: bigint): bigint;
  /** The pointer's fixup outcome; `pointer` reads a bind as zero and an unknown as its raw word. */
  resolvePointer(address: bigint): PointerResolution;
  /** The symbol a pointer at `address` is bound to, when it is a bind fixup. */
  bound(
    address: bigint,
  ): { readonly symbol: string; readonly library: string | null } | undefined;
  string(address: bigint): string;
  location(address: bigint): ResolvedMetadataLocation;
  evidence(address: bigint, description: string): BinaryMetadataEvidence;
  offset(address: bigint, size?: number): number;
}

const hex = (value: bigint) => `0x${value.toString(16)}`;
const decoded = { status: "decoded" as const, reason: null };
/**
 * objc4 `RO_HAS_SWIFT_INITIALIZER`: a Swift metadata initializer runs before
 * the class is realized. It writes each computed field offset into the ivar
 * offset storage, and replaces an ivar's size, type, and alignment when its
 * stored size does not match the field's layout.
 */
const RO_HAS_SWIFT_INITIALIZER = 1 << 6;

/** Admit the local class identity once for classes, superclasses and categories. */
const readLocalClass = (read: ObjcDispatchReaders, address: bigint) => {
  const ro = read.pointer(address + 32n) & ~7n;
  const name = read.string(read.pointer(ro + 24n));
  if (name.length === 0)
    throw malformedInput(
      "macho",
      `Objective-C class at ${hex(address)} has an empty name`,
    );
  return { ro, name };
};

/**
 * Resolve a class's superclass: a bind to `_OBJC_CLASS_$_Name` names a class
 * in another image; otherwise the pointer is a class_t in this image.
 */
const resolveSuperclass = (
  read: ObjcDispatchReaders,
  address: bigint,
  className: string,
  failures: string[],
): { name: string | null; address: string | null } => {
  const external = boundClassName(read, address + 8n);
  if (external !== undefined) return { name: external, address: null };
  const superclass = read.pointer(address + 8n);
  if (superclass === 0n) return { name: null, address: null };
  try {
    return {
      name: readLocalClass(read, superclass).name,
      address: hex(superclass),
    };
  } catch (cause: unknown) {
    if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
    failures.push(
      `Superclass pointer ${hex(superclass)} of ${className} could not be decoded: ${errorMessage(cause)}`,
    );
    return { name: null, address: hex(superclass) };
  }
};

/** What the `__objc_classlist` scan examined, in class-list slots. */
export interface ObjcClassListScan {
  readonly examined: number;
  /** Examined slots whose class object could not be read. */
  readonly unread: number;
  /** Examined slots whose pointer does not resolve to an object in this image. */
  readonly unresolved: number;
  /**
   * The scan stopped before the list's end, or the class-object allowance
   * refused a listed class object. A refused metaclass or nested record is
   * not a skipped listed class; its own row and facet state that.
   */
  readonly truncated: boolean;
  /** Class-list sections that declare more slots than their file bytes back. */
  readonly unbacked: readonly string[];
}

/**
 * Decode Objective-C protocol lists, classlists, methods, ivars and categories
 * into `result`. Class objects; protocols with the methods, ivars and
 * properties of classes and protocols; categories; and the relative pointers
 * their method lists record each spend their own family's allowance, so
 * member records cannot leave listed classes undiscovered.
 */
export const decodeObjcDispatchFacets = (input: {
  sections: readonly Section[];
  segments: readonly Segment[];
  readers: ObjcDispatchReaders;
  /** Class and metaclass objects reached from the class list. */
  classObjectBudget: DispatchRecordBudget;
  /** Protocols, and the members of classes and protocols. */
  budget: DispatchRecordBudget;
  categoryBudget: DispatchRecordBudget;
  relativePointerBudget: DispatchRecordBudget;
  maxListSlots: number;
  result: ObjcSwiftMetadata;
}): {
  failures: string[];
  categoryIssues: DecodeIssue[];
  examined: number;
  categoriesExamined: number;
  categoryProtocolDiscovery: CategoryScan["protocolDiscovery"];
  objcListScanTruncated: boolean;
  objcClassListScanTruncated: boolean;
  classList: ObjcClassListScan;
  /** Why Objective-C owners whose decoding stopped part way were left unread. */
  unreadOwners: readonly string[];
  /** Class and protocol lists whose records are not all backed by file bytes. */
  unbackedOwnerLists: readonly string[];
} => {
  const {
    sections,
    segments,
    readers: read,
    classObjectBudget,
    budget,
    categoryBudget,
    relativePointerBudget,
    maxListSlots,
    result,
  } = input;
  const failures: string[] = [];
  const unreadOwners: string[] = [];
  const unbackedOwnerLists: string[] = [];
  const categoryIssues: DecodeIssue[] = [];
  let classObjectsExamined = 0;
  /** Decode one method list; its records belong to the object that owns the list. */
  const methods = (
    list: bigint,
    className: string,
    methodType: "instance" | "class",
    category?: string,
    onTruncated?: () => void,
  ): ObjcSwiftMetadata["objc_dispatch_implementations"] => {
    const implementations: ObjcSwiftMetadata["objc_dispatch_implementations"] =
      [];
    if (list === 0n) return implementations;
    const owner = category === undefined ? budget : categoryBudget;
    const flags = read.u32(list),
      count = read.u32(list + 4n),
      relative = (flags & 0x80000000) !== 0;
    const stride = flags & 0xfffc;
    if (stride !== (relative ? 12 : 24))
      throw unsupportedInput(
        "macho",
        `Unsupported method stride/flags at ${hex(list)}`,
      );
    for (let index = 0; index < count; index++) {
      if (!owner.admit()) {
        onTruncated?.();
        break;
      }
      const entry = list + 8n + BigInt(index * stride);
      const rel = (field: bigint) => {
        const displacement = read.i32(field);
        const target = field + BigInt(displacement);
        let fileOffset: number | null = null;
        try {
          fileOffset = read.offset(target);
        } catch (cause: unknown) {
          if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
          // best-effort cleanup: serialized target remains unresolved.
          void cause;
        }
        if (relativePointerBudget.admit())
          result.relative_pointers.push({
            field: read.location(field),
            target: { address: hex(target), file_offset: fileOffset },
            displacement,
            indirectable: false,
            indirect: false,
            decode:
              fileOffset === null
                ? { status: "partial", reason: "relative_target_unmapped" }
                : decoded,
            evidence: read.evidence(
              field,
              "Signed-relative Objective-C method-list pointer",
            ),
          });
        return target;
      };
      let selectorAddress = relative ? rel(entry) : read.pointer(entry);
      if (relative && (flags & 0x40000000) === 0)
        selectorAddress = read.pointer(selectorAddress);
      const implementation = relative
        ? rel(entry + 8n)
        : read.pointer(entry + 16n);
      let implementationLocation: {
        address: string;
        file_offset: number;
      } | null = null;
      try {
        if (
          !segments.some(
            (segment) =>
              segment.executable &&
              implementation >= segment.address &&
              implementation < segment.address + segment.size,
          )
        )
          throw malformedInput(
            "macho",
            "Method implementation is not in an executable segment",
          );
        implementationLocation = read.location(implementation);
      } catch (cause: unknown) {
        if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
        // best-effort cleanup: external/chained pointers remain unresolved.
        void cause;
      }
      const selector = read.string(selectorAddress);
      if (selector.length === 0)
        throw malformedInput(
          "macho",
          "Objective-C method has an empty selector",
        );
      const implementationRecord = {
        class_name: className,
        selector,
        method_type: methodType,
        ...(category === undefined ? {} : { category }),
        implementation_address: implementationLocation?.address ?? null,
        location: read.location(entry),
        decode:
          implementationLocation === null
            ? {
                status: "partial" as const,
                reason: "implementation_pointer_unmapped_or_encoded",
              }
            : decoded,
        evidence: read.evidence(
          entry,
          relative
            ? "Encoded relative Objective-C method entry"
            : "Encoded absolute Objective-C method entry",
        ),
      };
      result.objc_dispatch_implementations.push(implementationRecord);
      implementations.push(implementationRecord);
    }
    return implementations;
  };
  const protocolReader = createObjcProtocolReader({
    readers: {
      u32: read.u32,
      pointer: read.pointer,
      resolvePointer: read.resolvePointer,
      string: read.string,
      location: read.location,
      evidence: read.evidence,
      admit: () => budget.admit(),
      i32: read.i32,
      u64: read.u64,
    },
    result,
    failures,
    unreadOwners,
  });
  // Each list scan has its own slot bound: zero and duplicate pointers do
  // not produce records, but still consume pointer-reading work. The bound
  // is per list so one list's slots cannot starve the other list's scan.
  // Record decoders retain their existing admission ownership.
  let objcListScanTruncated = false;
  let objcClassListScanTruncated = false;
  // A list slot names an object in this image only through a raw or rebased
  // pointer. A bind names another image's symbol, and a zero whose fixups are
  // unknown may be either, so neither establishes an empty slot. A nonzero
  // word whose fixups are unknown is still read, as structural metadata is,
  // but does not establish the object it names.
  const createListSlotReader = (slotBudget: DispatchRecordBudget) => {
    let listSlotsExamined = 0;
    const refuse = (
      field: bigint,
      reason: string,
      kind: "unmapped" | "unresolved",
    ) => {
      const admitted = slotBudget.admit();
      failures.push(`${hex(field)}: ${reason}`);
      return err(admitted ? kind : ("exhausted" as const));
    };
    return (
      field: bigint,
    ): Result<
      { readonly address: bigint; readonly membership: ObjcListMembership },
      "unmapped" | "unresolved" | "exhausted"
    > => {
      if (listSlotsExamined >= maxListSlots) {
        objcListScanTruncated = true;
        return err("exhausted");
      }
      listSlotsExamined++;
      let slot: PointerResolution;
      try {
        slot = read.resolvePointer(field);
      } catch (cause: unknown) {
        if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
        return refuse(field, errorMessage(cause), "unmapped");
      }
      if (slot.kind === "raw" || slot.kind === "rebase")
        return ok({ address: slot.target, membership: "established" });
      if (slot.kind === "unknown" && slot.raw !== 0n) {
        failures.push(
          `${hex(field)}: ${slot.reason}; read from its stored word ${hex(slot.raw)}`,
        );
        return ok({ address: slot.raw, membership: "unresolved" });
      }
      return refuse(
        field,
        slot.kind === "bind"
          ? `list slot is bound to ${slot.symbol}, not an object in this image`
          : slot.reason,
        "unresolved",
      );
    };
  };
  const readProtocolListSlot = createListSlotReader(budget);
  const readClassListSlot = createListSlotReader(classObjectBudget);
  for (const section of sections.filter(
    ({ name }) => name === "__objc_protolist",
  )) {
    if (section.size % 8 !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        "Misaligned Objective-C protocol list",
      );
    const span = sectionRecordSpan(section, 8);
    if (span.unbacked !== null) {
      failures.push(span.unbacked);
      unbackedOwnerLists.push(span.unbacked);
    }
    for (let index = 0; index < span.backed; index++) {
      if (budget.isFull()) {
        budget.markTruncated();
        break;
      }
      const field = section.address + BigInt(index * 8);
      const pointer = readProtocolListSlot(field);
      if (!pointer.ok) {
        if (pointer.error === "exhausted") break;
        continue;
      }
      try {
        protocolReader.record(pointer.value.address, pointer.value.membership);
      } catch (cause) {
        if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
        // record() admits the slot itself before decoding, so admitting
        // again here would count one protocol twice.
        failures.push(`${hex(field)}: ${errorMessage(cause)}`);
      }
    }
  }
  const visited = new Set<bigint>();
  // Classes read only through unresolved slots, until a slot establishes them.
  const unestablished = new Map<
    bigint,
    ObjcSwiftMetadata["objc_classes"][number]
  >();
  /**
   * False only when the class-object allowance refused this class object.
   * `membership` is the listing slot's, for a class read from the class list.
   */
  const readClass = (
    address: bigint,
    meta = false,
    membership?: ObjcListMembership,
  ): boolean => {
    if (address === 0n) return true;
    if (visited.has(address)) {
      // Any slot that establishes the address makes the class a member,
      // whichever slot the list visits first.
      const row = unestablished.get(address);
      if (row !== undefined && membership === "established") {
        row.list_membership = "established";
        unestablished.delete(address);
      }
      return true;
    }
    if (!classObjectBudget.admit()) return false;
    // Coverage counts admitted class objects, including recursively visited
    // metaclasses, in the same units as the decoded objc_classes rows.
    classObjectsExamined++;
    visited.add(address);
    const { ro, name } = readLocalClass(read, address);
    const roFlags = read.u32(ro);
    const root = (roFlags & 2) !== 0;
    const swiftInitialized = (roFlags & RO_HAS_SWIFT_INITIALIZER) !== 0;
    const superclass = resolveSuperclass(read, address, name, failures);
    if (superclass.name === null && superclass.address === null && !root)
      failures.push(
        `Superclass of ${name} requires external binding resolution`,
      );
    const ivarList = read.pointer(ro + 48n);
    let ivarCount: number | null = meta ? null : 0;
    let classListTruncated = false;
    const onTruncated = () => {
      classListTruncated = true;
    };
    if (ivarList !== 0n && !meta) {
      const stride = read.u32(ivarList),
        count = read.u32(ivarList + 4n);
      if (stride !== 32)
        throw unsupportedInput(
          "macho",
          "Unsupported Objective-C ivar entry size",
        );
      ivarCount = count;
      for (let index = 0; index < count; index++) {
        if (!budget.admit()) {
          classListTruncated = true;
          break;
        }
        const entry = ivarList + 8n + BigInt(index * stride);
        const encodedOffset = read.pointer(entry);
        let value: number | null = null;
        try {
          value = read.u32(encodedOffset);
        } catch (cause: unknown) {
          if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
          // Unresolved offsets are recorded; the cause adds no identity.
          void cause;
          failures.push(`Unresolved ivar offset pointer ${hex(encodedOffset)}`);
        }
        const ivarName = read.string(read.pointer(entry + 8n));
        if (ivarName.length === 0)
          throw malformedInput("macho", "Objective-C ivar has an empty name");
        const alignment = read.u32(entry + 24n);
        const size = read.u32(entry + 28n);
        // Swift stores 0 as the offset of a field whose offset is not fixed,
        // and size 0 and alignment 1 for a field type without a fixed layout;
        // its initializer assigns them at load. A field of a zero-size type,
        // such as `Void`, has the same bytes, and ivar_t does not record the
        // field's type, so its size stays unknown too.
        const offsetAssignedAtLoad = swiftInitialized && value === 0;
        const layoutAssignedAtLoad = swiftInitialized && size === 0;
        result.objc_ivars.push({
          class_name: name,
          name: ivarName,
          type_encoding: layoutAssignedAtLoad
            ? null
            : read.string(read.pointer(entry + 16n)),
          offset: offsetAssignedAtLoad ? null : value,
          size: layoutAssignedAtLoad ? null : size,
          // objc4 ivar_t::alignment(): ~0 means word alignment (8 for 32-byte entries).
          alignment: layoutAssignedAtLoad
            ? null
            : alignment === 0xffffffff
              ? 8
              : alignment < 31
                ? 2 ** alignment
                : null,
          location: read.location(entry),
          decode:
            value === null
              ? { status: "partial", reason: "ivar_offset_pointer_unresolved" }
              : offsetAssignedAtLoad || layoutAssignedAtLoad
                ? { status: "partial", reason: "ivar_layout_assigned_at_load" }
                : decoded,
          evidence: read.evidence(
            entry,
            "Objective-C ivar entry and encoded offset storage",
          ),
        });
      }
    }
    const classMethods = methods(
      read.pointer(ro + 32n),
      name,
      meta ? "class" : "instance",
      undefined,
      onTruncated,
    );
    const properties = readObjcPropertiesOf(read, ro + 64n, {
      owner: name,
      admit: () => budget.admit(),
      issues: categoryIssues,
      onTruncated,
    });
    const adoptedProtocols = protocolReader.readList(ro + 40n, onTruncated);
    if (!adoptedProtocols.ok)
      failures.push(
        `Protocol list of ${name}: ${adoptedProtocols.error.reason}`,
      );
    const protocols = adoptedProtocols.ok
      ? adoptedProtocols.value
      : adoptedProtocols.error.names;
    const classDecodeReasons = [
      ...(superclass.name === null && !root
        ? ["superclass_binding_unresolved"]
        : []),
      ...(classListTruncated ? ["max_records_reached"] : []),
      ...(adoptedProtocols.ok ? [] : ["protocol_list_unreadable"]),
    ];
    const row: ObjcSwiftMetadata["objc_classes"][number] = {
      name,
      super_class: superclass.name,
      is_meta_class: meta,
      is_root_class: root,
      methods: projectObjcClassMethods(classMethods),
      properties,
      protocols,
      ivar_count: ivarCount,
      instance_size: read.u32(ro + 8n),
      location: read.location(address),
      superclass_address: superclass.address,
      metaclass_address: meta ? null : hex(read.pointer(address)),
      ...(membership === undefined ? {} : { list_membership: membership }),
      decode:
        classDecodeReasons.length === 0
          ? decoded
          : { status: "partial", reason: classDecodeReasons.join("; ") },
      evidence: read.evidence(
        address,
        "Objective-C class and class_ro_t records",
      ),
    };
    result.objc_classes.push(row);
    if (membership === "unresolved") unestablished.set(address, row);
    if (!meta) {
      try {
        readClass(read.pointer(address), true);
      } catch (cause) {
        if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
        failures.push(`Metaclass of ${name}: ${errorMessage(cause)}`);
        unreadOwners.push(`metaclass of ${name}: ${errorMessage(cause)}`);
      }
    }
    return true;
  };
  // Slots the file backs; declared slots past them are named, not scanned.
  let classListSlots = 0;
  const classListUnbacked: string[] = [];
  let classListSlotsExamined = 0;
  let classListEntriesUnread = 0;
  let classListEntriesRefused = 0;
  let classListEntriesUnresolved = 0;
  for (const section of sections.filter(
    ({ name }) => name === "__objc_classlist",
  )) {
    if (section.size % 8 !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        "Misaligned Objective-C class-list size",
      );
    const span = sectionRecordSpan(section, 8);
    if (span.unbacked !== null) {
      failures.push(span.unbacked);
      classListUnbacked.push(span.unbacked);
      unbackedOwnerLists.push(span.unbacked);
    }
    classListSlots += span.backed;
    for (let index = 0; index < span.backed; index++) {
      if (classObjectBudget.isFull()) {
        classObjectBudget.markTruncated();
        break;
      }
      const field = section.address + BigInt(index * 8);
      const pointer = readClassListSlot(field);
      if (!pointer.ok) {
        if (pointer.error === "exhausted") {
          objcClassListScanTruncated = true;
          break;
        }
        classListSlotsExamined++;
        if (pointer.error === "unresolved") classListEntriesUnresolved++;
        else classListEntriesUnread++;
        continue;
      }
      classListSlotsExamined++;
      if (pointer.value.membership === "unresolved")
        classListEntriesUnresolved++;
      try {
        if (!readClass(pointer.value.address, false, pointer.value.membership))
          classListEntriesRefused++;
      } catch (cause) {
        if (expectedAppleMetadataReadFailure(cause) === null) throw cause;
        // The slot was already admitted inside readClass before anything
        // could throw (its admit runs before the first pointer read), so
        // admitting again here would count one class twice: at the budget
        // boundary it would break before appending the failure reason, and
        // with larger limits malformed classes would starve valid ones.
        classListEntriesUnread++;
        failures.push(`${hex(field)}: ${errorMessage(cause)}`);
        unreadOwners.push(`class at ${hex(field)}: ${errorMessage(cause)}`);
      }
    }
  }
  // Only listed class objects decide this coverage: a slot left unexamined
  // or a listed class the class-object allowance refused may hide a class.
  const classList: ObjcClassListScan = {
    examined: classListSlotsExamined,
    unread: classListEntriesUnread,
    unbacked: classListUnbacked,
    unresolved: classListEntriesUnresolved,
    truncated:
      objcClassListScanTruncated ||
      classListSlotsExamined < classListSlots ||
      classListEntriesRefused > 0,
  };
  const categories = decodeObjcCategories({
    sections,
    read,
    result,
    issues: categoryIssues,
    admit: () => categoryBudget.admit(),
    methods: (...list) => methods(...list).map(({ selector }) => selector),
    protocolList: (field, onTruncated) =>
      protocolReader.readList(field, onTruncated, () => categoryBudget.admit()),
    localClassName: (address) => readLocalClass(read, address).name,
  });
  return {
    failures,
    categoryIssues,
    examined: classObjectsExamined,
    categoriesExamined: categories.examined,
    categoryProtocolDiscovery: categories.protocolDiscovery,
    objcListScanTruncated,
    objcClassListScanTruncated,
    classList,
    unreadOwners,
    unbackedOwnerLists,
  };
};

import type { FileHandle } from "node:fs/promises";
import type {
  ArmElfMetadata,
  ArmIsaExtensionDeclaration,
} from "../domain/binaryTargetTypes.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { err, ok, type Result } from "../domain/result.js";
import { readElfHeaderFacts } from "../domain/elfFixedHeader.js";
import {
  elfDeclarationFailureMessage,
  readElfTableDeclarationsWithPolicy,
} from "../domain/elfDeclaredRanges.js";
import {
  readElfSectionHeader,
  elfSectionHeaderWidth,
} from "../domain/elfSectionHeader.js";
import { readLeb128, ULEB64 } from "../domain/leb128.js";
import { readElfDeclarations } from "./ElfDeclarationReader.js";

export interface ArmElfAttributesInspection {
  readonly cpuArch: number | null;
  readonly cpuArchProfile: string | null;
  readonly extensions: readonly ArmIsaExtensionDeclaration[];
  readonly limitations: readonly string[];
}

const SHT_ARM_ATTRIBUTES = 0x70000003;
const ARM_ATTRIBUTES_MAX_BYTES = 65536;
const ARM_ATTRIBUTES_MAX_TAGS = 4096;
const TAG_CPU_ARCH = 6;
const TAG_CPU_ARCH_PROFILE = 7;
const TAG_ABI_VFP_ARGS = 28;
const RETAINED_TAGS = new Set([TAG_ABI_VFP_ARGS, 44, 66, 68]);
const EF_ARM_ABI_FLOAT_MASK = 0x00000600;

const readUleb128 = (
  bytes: Buffer,
  start: number,
  end: number,
): { value: number; next: number } | null => {
  const read = readLeb128(bytes, start, Math.min(end, start + 5), ULEB64);
  return "failure" in read
    ? null
    : { value: Number(read.value), next: read.next };
};

const skipAttributesString = (
  bytes: Buffer,
  start: number,
  end: number,
): number | null => {
  const terminator = bytes.indexOf(0, start);
  return terminator < 0 || terminator >= end ? null : terminator + 1;
};

interface AeabiDeclarations {
  readonly observed: {
    readonly cpuArch: number | null;
    readonly cpuArchProfile: string | null;
  };
  readonly cpuArch: number | null;
  readonly cpuArchProfile: string | null;
  readonly extensions: readonly ArmIsaExtensionDeclaration[];
  readonly declarationConflict: boolean;
}

const NO_AEABI_DECLARATIONS: AeabiDeclarations = {
  observed: { cpuArch: null, cpuArchProfile: null },
  cpuArch: null,
  cpuArchProfile: null,
  extensions: [],
  declarationConflict: false,
};

const scanAeabiScope = (
  section: Buffer,
  start: number,
  end: number,
):
  | (Pick<AeabiDeclarations, "cpuArch" | "cpuArchProfile" | "extensions"> & {
      readonly repeatedDeclarationConflicts: boolean;
    })
  | null => {
  let cursor = start;
  let cpuArch: number | null = null;
  let cpuArchProfile: string | null = null;
  const extensions: ArmIsaExtensionDeclaration[] = [];
  let conflict = false;
  let tags = 0;
  while (cursor < end) {
    if ((tags += 1) > ARM_ATTRIBUTES_MAX_TAGS) return null;
    const tag = readUleb128(section, cursor, end);
    if (tag === null) return null;
    cursor = tag.next;
    if (tag.value === TAG_CPU_ARCH || tag.value === TAG_CPU_ARCH_PROFILE) {
      const value = readUleb128(section, cursor, end);
      if (value === null) return null;
      cursor = value.next;
      if (tag.value === TAG_CPU_ARCH) {
        if (cpuArch !== null && cpuArch !== value.value) conflict = true;
        cpuArch = value.value;
      } else if (value.value > 127) return null;
      else {
        const profile = String.fromCharCode(value.value);
        if (cpuArchProfile !== null && cpuArchProfile !== profile)
          conflict = true;
        cpuArchProfile = profile;
      }
      continue;
    }
    if (tag.value === 0 || (tag.value >= 1 && tag.value <= 3)) return null;
    if (tag.value === 32) {
      const compatibility = readUleb128(section, cursor, end);
      if (compatibility === null) return null;
      const next = skipAttributesString(section, compatibility.next, end);
      if (next === null) return null;
      cursor = next;
      continue;
    }
    if (tag.value === 4 || tag.value === 5) {
      const next = skipAttributesString(section, cursor, end);
      if (next === null) return null;
      cursor = next;
      continue;
    }
    if (tag.value > 32 && tag.value % 2 === 1) {
      const next = skipAttributesString(section, cursor, end);
      if (next === null) return null;
      cursor = next;
      continue;
    }
    const value = readUleb128(section, cursor, end);
    if (value === null) return null;
    cursor = value.next;
    if (RETAINED_TAGS.has(tag.value))
      extensions.push({ tag: tag.value, value: value.value });
  }
  return {
    cpuArch,
    cpuArchProfile,
    extensions,
    repeatedDeclarationConflicts: conflict,
  };
};

const skipAeabiIndices = (
  section: Buffer,
  start: number,
  end: number,
): number | null => {
  let cursor = start;
  for (;;) {
    const index = readUleb128(section, cursor, end);
    if (index === null) return null;
    if (index.value === 0) return index.next;
    cursor = index.next;
  }
};

const aeabiDeclarations = (
  section: Buffer,
  start: number,
  end: number,
): AeabiDeclarations | null => {
  let cursor = start;
  let declarations: Pick<AeabiDeclarations, "cpuArch" | "cpuArchProfile"> =
    NO_AEABI_DECLARATIONS;
  let allDeclarations: Pick<AeabiDeclarations, "cpuArch" | "cpuArchProfile"> =
    NO_AEABI_DECLARATIONS;
  const extensions: ArmIsaExtensionDeclaration[] = [];
  let conflict = false;
  const disagrees = (
    scanned: Pick<AeabiDeclarations, "cpuArch" | "cpuArchProfile">,
  ): boolean =>
    (scanned.cpuArch !== null &&
      allDeclarations.cpuArch !== null &&
      scanned.cpuArch !== allDeclarations.cpuArch) ||
    (scanned.cpuArchProfile !== null &&
      allDeclarations.cpuArchProfile !== null &&
      scanned.cpuArchProfile !== allDeclarations.cpuArchProfile);
  while (cursor < end) {
    const scope = readUleb128(section, cursor, end);
    if (scope === null || scope.value < 1 || scope.value > 3) return null;
    if (scope.next + 4 > end) return null;
    const blockEnd =
      cursor +
      new BinaryReader(section, true, "ARM attributes").u32(scope.next);
    if (blockEnd < scope.next + 4 || blockEnd > end) return null;
    const tagsStart =
      scope.value === 1
        ? scope.next + 4
        : skipAeabiIndices(section, scope.next + 4, blockEnd);
    if (tagsStart === null) return null;
    const scanned = scanAeabiScope(section, tagsStart, blockEnd);
    if (scanned === null) return null;
    if (scanned.repeatedDeclarationConflicts || disagrees(scanned))
      conflict = true;
    extensions.push(...scanned.extensions);
    allDeclarations = {
      cpuArch: scanned.cpuArch ?? allDeclarations.cpuArch,
      cpuArchProfile: scanned.cpuArchProfile ?? allDeclarations.cpuArchProfile,
    };
    if (scope.value === 1)
      declarations = {
        cpuArch: scanned.cpuArch ?? declarations.cpuArch,
        cpuArchProfile: scanned.cpuArchProfile ?? declarations.cpuArchProfile,
      };
    cursor = blockEnd;
  }
  return {
    ...declarations,
    extensions,
    observed: allDeclarations,
    declarationConflict: conflict,
  };
};

const armAttributesDeclarations = (section: Buffer): AeabiDeclarations => {
  if (section.length < 2 || section[0] !== 0x41) return NO_AEABI_DECLARATIONS;
  let cursor = 1;
  let merged: AeabiDeclarations | null = null;
  while (cursor + 4 <= section.length) {
    const subsectionEnd =
      cursor + new BinaryReader(section, true, "ARM attributes").u32(cursor);
    if (
      subsectionEnd <= cursor + 4 ||
      subsectionEnd > section.length ||
      subsectionEnd > cursor + ARM_ATTRIBUTES_MAX_BYTES
    )
      return NO_AEABI_DECLARATIONS;
    const ownerEnd = skipAttributesString(section, cursor + 4, subsectionEnd);
    if (ownerEnd === null) return NO_AEABI_DECLARATIONS;
    const owner = section.toString("binary", cursor + 4, ownerEnd - 1);
    if (owner === "aeabi") {
      const declarations = aeabiDeclarations(section, ownerEnd, subsectionEnd);
      if (declarations === null || declarations.declarationConflict)
        return NO_AEABI_DECLARATIONS;
      if (
        merged !== null &&
        ((merged.observed.cpuArch !== null &&
          declarations.observed.cpuArch !== null &&
          merged.observed.cpuArch !== declarations.observed.cpuArch) ||
          (merged.observed.cpuArchProfile !== null &&
            declarations.observed.cpuArchProfile !== null &&
            merged.observed.cpuArchProfile !==
              declarations.observed.cpuArchProfile))
      )
        return NO_AEABI_DECLARATIONS;
      merged =
        merged === null
          ? declarations
          : {
              cpuArch: declarations.cpuArch ?? merged.cpuArch,
              cpuArchProfile:
                declarations.cpuArchProfile ?? merged.cpuArchProfile,
              extensions: [...merged.extensions, ...declarations.extensions],
              observed: {
                cpuArch:
                  declarations.observed.cpuArch ?? merged.observed.cpuArch,
                cpuArchProfile:
                  declarations.observed.cpuArchProfile ??
                  merged.observed.cpuArchProfile,
              },
              declarationConflict: false,
            };
    }
    cursor = subsectionEnd;
  }
  return cursor === section.length
    ? (merged ?? NO_AEABI_DECLARATIONS)
    : NO_AEABI_DECLARATIONS;
};

export const readArmElfCpuArch = async (
  handle: FileHandle,
  metadata: ArmElfMetadata,
  checkCancelled: () => void,
): Promise<Result<ArmElfAttributesInspection, string>> => {
  checkCancelled();
  if (metadata.elfClass !== 32)
    return err("ARM attribute inspection currently supports ELF32 only");
  const fileSize = (await handle.stat()).size;
  checkCancelled();
  const read = async (
    offset: number,
    length: number,
    label: string,
  ): Promise<Result<Buffer, string>> => {
    checkCancelled();
    if (
      !Number.isSafeInteger(fileSize) ||
      offset < 0 ||
      length < 0 ||
      offset > fileSize - length
    )
      return err(`ARM ${label} lies outside the file`);
    const bytes = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      checkCancelled();
      const observed = await handle.read(
        bytes,
        total,
        length - total,
        offset + total,
      );
      checkCancelled();
      if (observed.bytesRead === 0) return err(`truncated ARM ${label}`);
      total += observed.bytesRead;
    }
    return ok(bytes);
  };
  const header = await read(0, 52, "ELF32 header");
  if (!header.ok) return header;
  const facts = readElfHeaderFacts(header.value, fileSize);
  if (!facts.ok) return err(facts.error.message);
  const { machine, elfClass, byteOrder, type, flags, headerSize } = facts.value;
  if (
    machine !== 40 ||
    elfClass !== metadata.elfClass ||
    byteOrder !== metadata.byteOrder ||
    type !== metadata.type ||
    flags !== metadata.flags ||
    headerSize !== metadata.headerSize
  )
    return err("ARM ELF header no longer matches the resolved identity");
  const observed = await readElfDeclarations(
    handle,
    header.value,
    readElfTableDeclarationsWithPolicy(header.value, fileSize, "observe"),
    checkCancelled,
  );
  if (!observed.ok) return err(elfDeclarationFailureMessage(observed.error));
  const { programs, sections } = observed.value.declarations;
  const truncation = observed.value.sectionTruncation;
  const limitations: string[] = [];
  if (truncation?.kind === "truncated_section_table")
    limitations.push(
      "ARM section header table at file offset " +
        truncation.offset +
        " extends beyond the captured file: examined " +
        truncation.examinedCount +
        " of " +
        truncation.declaredCount +
        " complete headers. Declarations in unavailable headers remain unknown.",
    );
  const declaredSectionCount =
    truncation?.kind === "truncated_section_table"
      ? truncation.declaredCount
      : BigInt(sections.count);
  const structure: readonly (readonly [bigint, bigint])[] = [
    [0n, BigInt(headerSize)],
    [
      sections.offset,
      sections.offset + declaredSectionCount * BigInt(sections.width),
    ],
    [
      programs.offset,
      programs.offset + BigInt(programs.count) * BigInt(programs.width),
    ],
  ];
  const overlapsStructure = (offset: bigint, size: bigint): boolean =>
    structure.some(
      ([start, end]) => start < end && offset < end && start < offset + size,
    );
  const locateAttributesSection = async (): Promise<
    Result<Buffer | undefined, string>
  > => {
    let section: Buffer | undefined;
    let attributeSectionSeen = false;
    const width = elfSectionHeaderWidth(elfClass);
    const perRead = Math.max(
      1,
      Math.floor((65536 - width) / sections.width) + 1,
    );
    for (let index = 1; index < sections.count; index += perRead) {
      const count = Math.min(perRead, sections.count - index);
      const contents = await read(
        Number(sections.offset) + index * sections.width,
        (count - 1) * sections.width + width,
        "section header table",
      );
      if (!contents.ok) return contents;
      for (let item = 0; item < count; item += 1) {
        checkCancelled();
        const position = item * sections.width;
        const parsed = readElfSectionHeader(
          contents.value.subarray(position, position + width),
          elfClass,
          byteOrder === "little",
        );
        if (!parsed.ok) return err(parsed.error.message);
        const { type, offset, size } = parsed.value;
        if (type !== SHT_ARM_ATTRIBUTES) continue;
        if (attributeSectionSeen)
          return err("duplicate ARM attribute sections in the section table");
        attributeSectionSeen = true;
        if (size === 0n) return err("invalid ARM attribute section size");
        if (size > BigInt(ARM_ATTRIBUTES_MAX_BYTES)) {
          limitations.push(
            "ARM attribute section at file offset " +
              offset +
              " exceeds the " +
              ARM_ATTRIBUTES_MAX_BYTES +
              "-byte inspection bound; declarations remain unknown.",
          );
          continue;
        }
        if (overlapsStructure(offset, size))
          return err(
            "ARM attribute section overlaps the ELF header or a header table",
          );
        const candidate = await read(
          Number(offset),
          Number(size),
          "attribute section",
        );
        if (!candidate.ok) return candidate;
        section = candidate.value;
      }
    }
    return ok(section);
  };
  const section = await locateAttributesSection();
  if (!section.ok) return section;
  const declarations =
    section.value === undefined
      ? NO_AEABI_DECLARATIONS
      : armAttributesDeclarations(section.value);
  return ok({
    ...declarations,
    extensions:
      (flags & EF_ARM_ABI_FLOAT_MASK) === 0
        ? declarations.extensions
        : declarations.extensions.filter(({ tag }) => tag !== TAG_ABI_VFP_ARGS),
    limitations,
  });
};

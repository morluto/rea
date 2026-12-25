import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import { hasDosMzMagic } from "../../domain/dosMz.js";
import type { BinaryArchitecture } from "../../domain/binaryTargetTypes.js";
import { elfArchitecture } from "../../domain/elfFixedHeader.js";
import {
  DWARF_SECTION_ROLES,
  MAX_DWARF_DECOMPRESSED_SECTION_BYTES,
  type DwarfSectionRole,
} from "../../domain/native/dwarfUnits.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { peSubjectArchitecture } from "../../domain/peMachine.js";
import {
  claimsElfImage,
  BinaryFormatFailure,
  BinaryReader,
  exactBinaryNumber,
  BinaryResourceFailure,
  DEFAULT_NATIVE_STRUCTURE_BYTES,
  nativeStructureFailure,
  type ImageSection,
} from "../../domain/binaryContainer.js";
import {
  decodeElfCompressedSection,
  decodeElfCompressedSectionCooperative,
  decodeElfGnuZlibSection,
  type ElfCompressedSectionResult,
} from "../../domain/native/elfCompressedSection.js";
import type { ZstandardFramePause } from "../../domain/compression/zstandardExactFrame.js";
import { ZstandardFrameAllowanceError } from "../../domain/compression/zstandardFrameAllowance.js";
import { readMachoImageFromReader } from "../../domain/apple/machoImage.js";
import {
  readElfDirectoryFromReader,
  readPeSectionDirectory,
  type ElfSectionDirectory,
  type NativeSection,
  type NativeSectionDirectory,
} from "../../domain/native/nativeSectionDirectory.js";
import {
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";
import {
  loadElfDebugRelocations,
  type DwarfFieldRelocator,
} from "./ElfDebugRelocations.js";

const SHF_GROUP = 0x200n;
const SHF_COMPRESSED = 0x800n;
const ET_REL = 1;
const ROLES = new Set<string>(DWARF_SECTION_ROLES);
const SHT_NOBITS = 8;
const MACHO_DWARF_SEGMENT = "__DWARF,";
const MACHO_ZERO_FILL_TYPES = new Set([0x1, 0xc, 0x12]);
const SPLIT_DEBUG_INFO = ".debug_info.dwo";
const TYPE_UNIT_SECTIONS = new Set([".debug_types", ".debug_types.dwo"]);
export const DWARF_RETAINED_SECTIONS_LIMIT = "retained-dwarf-section-bytes";
const DUPLICATE_SECTION =
  "Duplicate section; another file-backed copy was read";

export class DwarfSectionAllowanceFailure extends ParseFailureError<"limit"> {
  constructor(
    readonly section: string,
    readonly requiredBytes: bigint,
    readonly maximumBytes: number,
  ) {
    super({
      kind: "limit",
      format: "dwarf",
      detail: `${section} decompresses to ${requiredBytes.toString()} bytes, above the ${String(maximumBytes)}-byte DWARF section allowance`,
      limit: {
        name: "decompressed_section_bytes",
        maximum: maximumBytes,
        required: requiredBytes,
      },
    });
    this.name = "DwarfSectionAllowanceFailure";
  }
}

interface DwarfSectionLocation {
  readonly name: string;
  readonly role: DwarfSectionRole;
  readonly offset: number;
  readonly size: number;
  readonly compression: "none" | "zlib" | "zstd";
}

export interface LocatedDwarfSection extends DwarfSectionLocation {
  readonly uncompressed_size: number;
  readonly bytes: Buffer;
}

export interface DwarfSectionOmission {
  readonly name: string;
  readonly reason: string;
}

export type DebugInfoAvailability =
  | { readonly state: "read"; readonly unreadCopies: number }
  | { readonly state: "absent" }
  | { readonly state: "no_contents" }
  | { readonly state: "unreadable"; readonly reason: string };

interface DwarfImageMetadata {
  readonly format: "elf" | "pe" | "macho";
  readonly bits: 32 | 64;
  readonly byte_order: "little" | "big";
  readonly machine: number | null;
  readonly unreadTypeUnitSections: readonly string[];
  readonly architecture: BinaryArchitecture | null;
  readonly gnuDebugLink: boolean;
  readonly unappliedDebugRelocations: readonly string[];
  readonly relocateDebugField?: DwarfFieldRelocator;
}

export interface LocatedDwarfImage extends DwarfImageMetadata {
  readonly sections: readonly LocatedDwarfSection[];
  readonly omissions: readonly DwarfSectionOmission[];
  readonly debugInfo: DebugInfoAvailability;
  readonly info: Buffer | null;
  readonly abbrev: Buffer | null;
  readonly str: Buffer | null;
  readonly lineStr: Buffer | null;
  readonly strOffsets: Buffer | null;
  readonly infoFileOffset: number | null;
  readonly infoCompressed: boolean;
}

interface UnreadSection {
  readonly kind: "no_contents" | "unreadable" | "duplicate";
  readonly reason: string;
}

interface Candidate extends DwarfSectionLocation {
  readonly unread: UnreadSection | null;
  readonly body: Buffer;
  readonly uncompressedSize: number;
}

const readSourceSlice = (
  source: ByteSource,
  offset: number,
  length: number,
): Promise<Buffer> => {
  if (offset < 0) return Promise.resolve(Buffer.alloc(0));
  return readByteSourceSlice(source, offset, length);
};

const storedDwarfSections = (source: ByteSource) => {
  const admitted: { readonly offset: number; readonly bytes: Buffer }[] = [];
  let retained = 0;
  return async (offset: number, size: number): Promise<Buffer> => {
    const cached = admitted.find(
      ({ offset: start, bytes }) =>
        offset >= start && offset + size <= start + bytes.length,
    );
    if (cached !== undefined) {
      const start = offset - cached.offset;
      return cached.bytes.subarray(start, start + size);
    }
    if (offset + size <= (source.prefix?.length ?? 0))
      return readSourceSlice(source, offset, size);
    if (size > source.size - retained)
      throw new BinaryResourceFailure(
        "structure",
        source.size,
        "Retained file-backed DWARF sections would exceed the admitted image size.",
        DWARF_RETAINED_SECTIONS_LIMIT,
        "bytes",
      );
    const bytes = await readSourceSlice(source, offset, size);
    retained += bytes.length;
    admitted.push({ offset, bytes });
    return bytes;
  };
};

export const locateDwarfSectionsFromHandle = async (
  source: ByteSource,
  maximumDecodedBytes = MAX_DWARF_DECOMPRESSED_SECTION_BYTES,
  pause?: ZstandardFramePause,
  structureBytes = DEFAULT_NATIVE_STRUCTURE_BYTES,
): Promise<LocatedDwarfImage> => {
  const budget: InflateBudget = {
    allowance: maximumDecodedBytes,
    used: 0,
    structureBytes,
  };
  const magic = await readSourceSlice(source, 0, Math.min(4, source.size));
  if (claimsElfImage(magic, source.size))
    return finish(await locateElf(source, budget, pause));
  if (hasDosMzMagic(magic)) return finish(await locatePe(source, budget));
  if (
    magic.length >= 4 &&
    isMachoMagic(
      ((magic[0]! << 24) | (magic[1]! << 16) | (magic[2]! << 8) | magic[3]!) >>>
        0,
    )
  )
    return finish(await locateMacho(source, budget));
  throw new BinaryFormatFailure(
    "unsupported",
    "File is not an ELF, PE, or Mach-O image",
  );
};

const isMachoMagic = (magic: number): boolean =>
  magic === 0xfeedface ||
  magic === 0xfeedfacf ||
  magic === 0xcefaedfe ||
  magic === 0xcffaedfe;

const roleOf = (normalized: string): DwarfSectionRole | null =>
  ROLES.has(normalized) ? (normalized as DwarfSectionRole) : null;

const objectSectionRole = (stored: string): DwarfSectionRole | null =>
  roleOf(normalizeObjectSectionName(stored));

const normalizeObjectSectionName = (stored: string): string =>
  stored.startsWith(".zdebug_")
    ? `.debug_${stored.slice(".zdebug_".length)}`
    : stored;

const holdsTypeUnits = (stored: string): boolean =>
  TYPE_UNIT_SECTIONS.has(normalizeObjectSectionName(stored));

const machoHoldsTypeUnits = (stored: string): boolean =>
  stored === "__debug_types" || stored === "__zdebug_types";

const machoSectionRole = (stored: string): DwarfSectionRole | null => {
  if (stored === "__debug_str_offs" || stored === "__zdebug_str_off")
    return ".debug_str_offsets";
  if (stored === "__zdebug_line_st") return ".debug_line_str";
  if (stored.startsWith("__zdebug_"))
    return roleOf(`.debug_${stored.slice("__zdebug_".length)}`);
  return stored.startsWith("__debug_") ? roleOf(`.${stored.slice(2)}`) : null;
};

const gnuZdebugName = (name: string): boolean =>
  name.startsWith(".zdebug_") || name.startsWith("__zdebug_");

const decodeBudget = (budget: InflateBudget, name: string): number => {
  if (budget.used >= budget.allowance)
    throw new DwarfSectionAllowanceFailure(
      name,
      BigInt(budget.used) + 1n,
      budget.allowance,
    );
  return budget.allowance - budget.used;
};

const unread = (
  name: string,
  role: DwarfSectionRole,
  kind: UnreadSection["kind"],
  reason: string,
): Candidate => ({
  name,
  role,
  offset: 0,
  size: 0,
  unread: { kind, reason },
  body: Buffer.alloc(0),
  compression: "none",
  uncompressedSize: 0,
});

const storedCandidate = (
  name: string,
  role: DwarfSectionRole,
  offset: number,
  size: number,
  body: Buffer,
): Candidate => ({
  name,
  role,
  offset,
  size,
  unread: null,
  body,
  compression: "none",
  uncompressedSize: size,
});

const settle = (
  candidate: Candidate,
  satisfied: Set<DwarfSectionRole>,
): Candidate => {
  if (candidate.unread !== null) return candidate;
  if (candidate.role === ".debug_info" && candidate.body.length === 0)
    return unread(
      candidate.name,
      candidate.role,
      "no_contents",
      `${candidate.name} stores no bytes`,
    );
  satisfied.add(candidate.role);
  return candidate;
};

const admitDecoded = (
  name: string,
  role: DwarfSectionRole,
  offset: number,
  size: number,
  decoded: ElfCompressedSectionResult,
  budget: InflateBudget,
  unsupported: string,
): Candidate => {
  if (decoded.state === "limit") {
    const demanded =
      decoded.requiredBytes > BigInt(budget.allowance)
        ? decoded.requiredBytes
        : decoded.requiredBytes + BigInt(budget.used);
    throw new DwarfSectionAllowanceFailure(name, demanded, budget.allowance);
  }
  if (decoded.state === "configuration") throw decoded.error;
  if (decoded.state === "work_limit")
    throw new ZstandardFrameAllowanceError(
      { maxFrames: decoded.value, source: decoded.source },
      decoded.offset,
    );
  if (decoded.state === "malformed") {
    budget.used += decoded.inflatedBytes;
    return unread(name, role, "unreadable", decoded.message);
  }
  if (decoded.state === "unsupported")
    return unread(name, role, "unreadable", unsupported);
  budget.used += decoded.inflatedBytes;
  return {
    name,
    role,
    offset,
    size,
    unread: null,
    body: decoded.bytes,
    compression: decoded.compression,
    uncompressedSize: decoded.bytes.length,
  };
};

const outsideFile = (name: string, role: DwarfSectionRole): Candidate =>
  unread(name, role, "unreadable", `${name} range is outside the file`);

const fits = (offset: bigint, size: bigint, fileBytes: number): boolean =>
  offset >= 0n &&
  size >= 0n &&
  offset <= BigInt(fileBytes) &&
  size <= BigInt(fileBytes) - offset;

const asNumber = (value: bigint): number =>
  exactBinaryNumber(value, "Section offset");

interface ImageIdentity extends DwarfImageMetadata {
  readonly candidates: readonly Candidate[];
}

interface InflateBudget {
  readonly allowance: number;
  used: number;
  readonly structureBytes: number;
}

const groupOmissions = (
  omitted: readonly DwarfSectionOmission[],
): DwarfSectionOmission[] => {
  const groups = new Map<
    string,
    { readonly omission: DwarfSectionOmission; count: number }
  >();
  for (const omission of omitted) {
    const key = JSON.stringify([omission.name, omission.reason]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { omission, count: 1 });
    else group.count += 1;
  }
  return [...groups.values()].map(({ omission, count }) =>
    count === 1
      ? omission
      : {
          ...omission,
          reason: `${omission.reason} (${String(count)} sections)`,
        },
  );
};

const debugInfoAvailability = (
  candidates: readonly Candidate[],
): DebugInfoAvailability => {
  const matches = candidates.filter(({ role }) => role === ".debug_info");
  if (matches.length === 0) return { state: "absent" };
  if (matches.some((candidate) => candidate.unread === null))
    return {
      state: "read",
      unreadCopies: matches.filter(
        ({ unread }) => unread !== null && unread.kind !== "no_contents",
      ).length,
    };
  const reason = matches.find(({ unread }) => unread?.kind === "unreadable")
    ?.unread?.reason;
  return reason === undefined
    ? { state: "no_contents" }
    : { state: "unreadable", reason };
};

const finish = (image: ImageIdentity): LocatedDwarfImage => {
  const sections: LocatedDwarfSection[] = [];
  const omitted: DwarfSectionOmission[] = [];
  const chosen = new Map<DwarfSectionRole, LocatedDwarfSection>();
  for (const role of DWARF_SECTION_ROLES) {
    const matches = image.candidates.filter(
      (candidate) => candidate.role === role,
    );
    if (matches.length === 0)
      omitted.push({
        name: role,
        reason: `${role} was not observed in this file`,
      });
    const first = matches.find((candidate) => candidate.unread === null);
    for (const candidate of matches)
      if (candidate !== first)
        omitted.push({
          name: candidate.name,
          reason: candidate.unread?.reason ?? DUPLICATE_SECTION,
        });
    if (first === undefined) continue;
    const section: LocatedDwarfSection = {
      name: first.name,
      role,
      offset: first.offset,
      size: first.size,
      compression: first.compression,
      uncompressed_size: first.uncompressedSize,
      bytes: first.body,
    };
    chosen.set(role, section);
    sections.push(section);
  }
  for (const name of image.unreadTypeUnitSections)
    omitted.push({ name, reason: "Type units in this section are not read" });
  const info = chosen.get(".debug_info");
  return {
    format: image.format,
    bits: image.bits,
    byte_order: image.byte_order,
    machine: image.machine,
    unreadTypeUnitSections: image.unreadTypeUnitSections,
    architecture: image.architecture,
    sections,
    omissions: groupOmissions(omitted),
    gnuDebugLink: image.gnuDebugLink,
    debugInfo: debugInfoAvailability(image.candidates),
    info: info?.bytes ?? null,
    abbrev: chosen.get(".debug_abbrev")?.bytes ?? null,
    str: chosen.get(".debug_str")?.bytes ?? null,
    lineStr: chosen.get(".debug_line_str")?.bytes ?? null,
    strOffsets: chosen.get(".debug_str_offsets")?.bytes ?? null,
    infoFileOffset:
      info === undefined || info.compression !== "none" ? null : info.offset,
    infoCompressed: info !== undefined && info.compression !== "none",
    unappliedDebugRelocations: image.unappliedDebugRelocations,
    ...(image.relocateDebugField === undefined
      ? {}
      : { relocateDebugField: image.relocateDebugField }),
  };
};

function* elfDwarfReadOrder(
  directory: ElfSectionDirectory,
): Iterable<NativeSection> {
  if (directory.elf_type !== ET_REL) {
    yield* directory.sections;
    return;
  }
  // DWARF 5 type units can precede the compile unit in grouped .debug_info.
  const groupedInfo: NativeSection[] = [];
  for (const section of directory.sections) {
    if (
      (section.flags & SHF_GROUP) !== 0n &&
      section.name !== null &&
      objectSectionRole(section.name) === ".debug_info"
    )
      groupedInfo.push(section);
    else yield section;
  }
  yield* groupedInfo;
}

const locateElf = async (
  source: ByteSource,
  budget: InflateBudget,
  pause?: ZstandardFramePause,
): Promise<ImageIdentity> => {
  const directory = await readElfDirectoryFromReader(
    source,
    pause ?? (() => Promise.resolve()),
    "inspect_dwarf_units",
    { structureBytes: budget.structureBytes },
  );
  if (directory.section_names_limitation !== undefined)
    throw new BinaryFormatFailure(
      "unsupported",
      directory.section_names_limitation,
    );
  const unreadTypeUnitSections: string[] = [];
  let gnuDebugLink = false;
  const candidates: Candidate[] = [];
  const chosen = new Map<DwarfSectionRole, number>();
  const satisfied = new Set<DwarfSectionRole>();
  const readStored = storedDwarfSections(source);
  for (const section of elfDwarfReadOrder(directory)) {
    if (section.name_state !== "known" || section.name === null)
      throw new BinaryFormatFailure(
        "unsupported",
        "ELF section names are incomplete",
      );
    if (section.name === ".gnu_debuglink") gnuDebugLink = true;
    if (normalizeObjectSectionName(section.name) === SPLIT_DEBUG_INFO) {
      candidates.push(
        unread(
          section.name,
          ".debug_info",
          "unreadable",
          `Split DWARF section ${section.name} is not read`,
        ),
      );
      continue;
    }
    if (
      holdsTypeUnits(section.name) &&
      section.type !== SHT_NOBITS &&
      section.size > 0n
    )
      unreadTypeUnitSections.push(section.name);
    const role = objectSectionRole(section.name);
    if (role === null) continue;
    const name = section.name;
    if (section.type === SHT_NOBITS) {
      candidates.push(
        unread(name, role, "no_contents", `${name} is not file-backed`),
      );
      continue;
    }
    if (!fits(section.offset, section.size, source.size)) {
      candidates.push(outsideFile(name, role));
      continue;
    }
    if (satisfied.has(role)) {
      candidates.push(unread(name, role, "duplicate", DUPLICATE_SECTION));
      continue;
    }
    const offset = asNumber(section.offset);
    const size = asNumber(section.size);
    const gnuZlib = name.startsWith(".zdebug_");
    const compressed = (section.flags & SHF_COMPRESSED) !== 0n;
    if (!compressed && !gnuZlib) {
      const stored = await readStored(offset, size);
      candidates.push(
        settle(storedCandidate(name, role, offset, size, stored), satisfied),
      );
      if (satisfied.has(role)) chosen.set(role, section.index);
      continue;
    }
    const stored = await readSourceSlice(source, offset, size);
    const decoded = compressed
      ? pause === undefined
        ? decodeElfCompressedSection(
            stored,
            section.flags,
            directory.bits,
            directory.little,
            decodeBudget(budget, name),
            `ELF ${name} section`,
          )
        : await decodeElfCompressedSectionCooperative(
            stored,
            section.flags,
            directory.bits,
            directory.little,
            decodeBudget(budget, name),
            `ELF ${name} section`,
            pause,
          )
      : decodeElfGnuZlibSection(
          stored,
          decodeBudget(budget, name),
          `ELF ${name} section`,
        );
    const candidate = admitDecoded(
      name,
      role,
      offset,
      size,
      decoded,
      budget,
      `ELF ${name} compression type ${
        decoded.state === "unsupported"
          ? String(decoded.compressionType)
          : "unknown"
      } is unsupported`,
    );
    candidates.push(settle(candidate, satisfied));
    if (satisfied.has(role)) chosen.set(role, section.index);
  }
  const relocations =
    directory.elf_type === ET_REL
      ? await loadElfDebugRelocations({
          directory,
          machine: directory.machine,
          fileBytes: source.size,
          chosen,
          normalizeName: normalizeObjectSectionName,
          read: readStored,
          pause: pause ?? (() => Promise.resolve()),
        })
      : null;
  return {
    format: "elf",
    bits: directory.bits,
    byte_order: directory.little ? "little" : "big",
    machine: directory.machine,
    unreadTypeUnitSections,
    architecture: elfArchitecture(directory.machine) ?? null,
    candidates,
    gnuDebugLink,
    unappliedDebugRelocations: relocations?.unapplied ?? [],
    ...(relocations === null
      ? {}
      : { relocateDebugField: relocations.relocate }),
  };
};

const adoptStored = async (
  name: string,
  role: DwarfSectionRole,
  offset: number,
  size: number,
  source: ByteSource,
  readStored: ReturnType<typeof storedDwarfSections>,
  budget: InflateBudget,
  satisfied: Set<DwarfSectionRole>,
  subject: string,
): Promise<Candidate> => {
  if (satisfied.has(role))
    return unread(name, role, "duplicate", DUPLICATE_SECTION);
  if (!gnuZdebugName(name)) {
    const stored = await readStored(offset, size);
    return settle(storedCandidate(name, role, offset, size, stored), satisfied);
  }
  const stored = await readSourceSlice(source, offset, size);
  const candidate = admitDecoded(
    name,
    role,
    offset,
    size,
    decodeElfGnuZlibSection(stored, decodeBudget(budget, name), subject),
    budget,
    `${subject} compression is unsupported`,
  );
  return settle(candidate, satisfied);
};

const locatePe = async (
  source: ByteSource,
  budget: InflateBudget,
): Promise<ImageIdentity> => {
  const directory = await readPeDirectory(source, budget.structureBytes);
  const names = await peSectionNames(source, directory, budget.structureBytes);
  const unreadTypeUnitSections: string[] = [];
  const candidates: Candidate[] = [];
  const satisfied = new Set<DwarfSectionRole>();
  const readStored = storedDwarfSections(source);
  for (const section of directory.sections) {
    const name = names.get(section.index);
    if (name === undefined) continue;
    if (holdsTypeUnits(name) && section.size > 0n)
      unreadTypeUnitSections.push(name);
    const role = objectSectionRole(name);
    if (role === null) continue;
    if (!fits(section.offset, section.size, source.size)) {
      candidates.push(outsideFile(name, role));
      continue;
    }
    const offset = asNumber(section.offset);
    const size = asNumber(section.size);
    candidates.push(
      await adoptStored(
        name,
        role,
        offset,
        size,
        source,
        readStored,
        budget,
        satisfied,
        `PE ${name} section`,
      ),
    );
  }
  return {
    format: "pe",
    bits: directory.bits,
    byte_order: "little",
    machine: directory.machine,
    architecture:
      peSubjectArchitecture(
        directory.machine,
        directory.bits === 64 ? "pe32-plus" : "pe32",
      ) ?? null,
    candidates,
    gnuDebugLink: [...names.values()].includes(".gnu_debuglink"),
    unappliedDebugRelocations: [],
    unreadTypeUnitSections,
  };
};

const readPeDirectory = async (source: ByteSource, structureBytes: number) => {
  const steps = readPeSectionDirectory(source.size, structureBytes);
  let next = steps.next();
  while (!next.done) {
    const { offset, size } = next.value;
    next = steps.next(await readSourceSlice(source, offset, size));
  }
  return next.value;
};

const peSectionNames = async (
  source: ByteSource,
  directory: NativeSectionDirectory,
  structureBytes: number,
): Promise<ReadonlyMap<number, string>> => {
  const { sections } = directory;
  const names = new Map<number, string>();
  const decodedNames = new Map<number, string>();
  let decodedNameBytes = 0;
  const long = sections.filter(
    (section) => section.name !== null && section.name.startsWith("/"),
  );
  let strings: Buffer | null = null;
  if (long.length > 0) {
    if (directory.pe_symbol_table === undefined)
      throw new BinaryFormatFailure(
        "malformed",
        "PE string table is unavailable",
      );
    const { offset: symbolOffset, count: symbolCount } =
      directory.pe_symbol_table;
    const table =
      symbolOffset === 0 || symbolOffset > source.size
        ? null
        : symbolOffset + symbolCount * 18;
    if (table === null || symbolCount > source.size || table > source.size - 4)
      throw new BinaryFormatFailure(
        "malformed",
        "PE long section name string table is unavailable",
      );
    const sizeHeader = await readSourceSlice(source, table, 4);
    const tableSize = new BinaryReader(sizeHeader, true, "pe").u32(0);
    if (tableSize < 4 || tableSize > source.size - table)
      throw new BinaryFormatFailure(
        "malformed",
        "PE long section name string table is truncated",
      );
    strings = await readSourceSlice(source, table, tableSize);
  }
  for (const section of sections) {
    const raw = section.name ?? "";
    if (!raw.startsWith("/")) {
      if (raw.length > 0) names.set(section.index, raw);
      continue;
    }
    let at = NaN;
    if (/^\/[0-9]+$/u.test(raw)) at = Number(raw.slice(1));
    else if (/^\/\/[A-Za-z0-9+/]{6}$/u.test(raw)) {
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      at = 0;
      for (const digit of raw.slice(2)) at = at * 64 + alphabet.indexOf(digit);
    }
    if (
      strings === null ||
      !Number.isSafeInteger(at) ||
      at < 4 ||
      at >= strings.length
    )
      throw new BinaryFormatFailure(
        "malformed",
        `PE section name ${raw} could not be resolved`,
      );
    const cached = decodedNames.get(at);
    if (cached !== undefined) {
      names.set(section.index, cached);
      continue;
    }
    const remainingCharacters = Math.floor(
      (structureBytes - decodedNameBytes) / 2,
    );
    const end = Math.min(strings.length, at + remainingCharacters + 1);
    const relativeNul = strings.subarray(at, end).indexOf(0);
    if (relativeNul < 0 && end - at > remainingCharacters)
      throw nativeStructureFailure(
        "Decoded PE section names",
        decodedNameBytes + (end - at) * 2,
        structureBytes,
      );
    const nul = relativeNul < 0 ? -1 : at + relativeNul;
    if (nul < 0)
      throw new BinaryFormatFailure(
        "malformed",
        `PE section name ${raw} could not be resolved`,
      );
    decodedNameBytes += (nul - at) * 2;
    const name = strings.toString("latin1", at, nul);
    decodedNames.set(at, name);
    names.set(section.index, name);
  }
  return names;
};

const locateMacho = async (
  source: ByteSource,
  budget: InflateBudget,
): Promise<ImageIdentity> => {
  const image = await readMachoImageFromReader(source, budget.structureBytes);
  const unreadTypeUnitSections: string[] = [];
  const candidates: Candidate[] = [];
  const satisfied = new Set<DwarfSectionRole>();
  const readStored = storedDwarfSections(source);
  for (const section of image.sections) {
    if (section.format !== "macho") continue;
    if (!section.name.startsWith(MACHO_DWARF_SEGMENT)) continue;
    const name = section.section_name;
    if (
      machoHoldsTypeUnits(name) &&
      !MACHO_ZERO_FILL_TYPES.has(section.type) &&
      section.declared_range.size > 0n
    )
      unreadTypeUnitSections.push(name);
    const role = machoSectionRole(name);
    if (role === null) continue;
    if (MACHO_ZERO_FILL_TYPES.has(section.type)) {
      candidates.push(
        unread(name, role, "no_contents", `${name} is not file-backed`),
      );
      continue;
    }
    if (!machoReadable(section, source.size)) {
      candidates.push(outsideFile(name, role));
      continue;
    }
    const offset = Number(section.declared_range.offset);
    const size = Number(section.declared_range.size);
    candidates.push(
      await adoptStored(
        name,
        role,
        offset,
        size,
        source,
        readStored,
        budget,
        satisfied,
        `Mach-O ${name} section`,
      ),
    );
  }
  return {
    format: "macho",
    bits: image.bits,
    byte_order: image.byte_order,
    machine: image.macho_cpu_type,
    architecture: binaryMetadataArchitecture(image.architecture) ?? null,
    candidates,
    gnuDebugLink: false,
    unappliedDebugRelocations: [],
    unreadTypeUnitSections,
  };
};

const machoReadable = (
  section: Extract<ImageSection, { format: "macho" }>,
  fileBytes: number,
): boolean =>
  section.on_disk ||
  (section.size === 0 &&
    !section.segment_unmapped &&
    section.declared_range.size === 0n &&
    section.declared_range.offset >= 0n &&
    section.declared_range.offset <= BigInt(fileBytes));

import { BinaryReader } from "./binaryContainer.js";
import { readElfAttributeUleb } from "./elfAttributeUleb.js";
import type {
  ElfSectionOverlap,
  RiscvIsaDeclaration,
} from "./binaryTargetTypes.js";
import type { ElfDeclarationRead } from "./elfDeclaredRanges.js";
import type { ElfSectionHeader } from "./elfSectionHeader.js";
import { elfSectionOverlapCollector } from "./elfSectionOverlap.js";
import { visitElfSectionHeaders } from "./elfSectionTable.js";
import { err, ok, type Result } from "./result.js";

/** `EF_RISCV_FLOAT_ABI` declarations in `e_flags`, named as the psABI names them. */
export const RISCV_FLOAT_ABIS = ["soft", "single", "double", "quad"] as const;
export type RiscvFloatAbi = (typeof RISCV_FLOAT_ABIS)[number];

const EF_RISCV_FLOAT_ABI = 0x0006;

/** The float ABI that bits 1–2 of an ELF `e_flags` word declare. */
export const riscvFloatAbi = (flags: number): RiscvFloatAbi =>
  RISCV_FLOAT_ABIS[(flags & EF_RISCV_FLOAT_ABI) >>> 1]!;

/** The psABI name of a class and float ABI; RV32 has no named quad-float ABI. */
export const riscvAbiName = (
  elfClass: 32 | 64,
  floatAbi: RiscvFloatAbi,
): string | null =>
  elfClass === 32 && floatAbi === "quad"
    ? null
    : `${elfClass === 32 ? "ilp32" : "lp64"}${
        { soft: "", single: "f", double: "d", quad: "q" }[floatAbi]
      }`;

/** `SHT_RISCV_ATTRIBUTES`, the psABI's build-attributes section type. */
export const SHT_RISCV_ATTRIBUTES = 0x70000003;
/** Bound the section read before its declared size can drive allocation. */
export const RISCV_ATTRIBUTES_MAX_BYTES = 4096;

const FORMAT_VERSION = 0x41;
const TAG_FILE = 1;
const TAG_SECTION = 2;
const TAG_SYMBOL = 3;
const TAG_RISCV_ARCH = 5;
// RISC-V psABI attributes include the three deprecated privilege-version tags.
const KNOWN_RISCV_ATTRIBUTE_TAGS = new Set([
  4,
  TAG_RISCV_ARCH,
  6,
  8,
  10,
  12,
  14,
  16,
]);

/**
 * Read `Tag_RISCV_arch` from a `.riscv.attributes` section; null means the
 * section declares no ISA string. Decode known unused tags and optional tags
 * by the psABI's odd-string, even-integer rule. Unknown mandatory tags leave
 * the file-level declaration unavailable.
 * Other vendors and section or symbol scopes fail closed: their declarations
 * are not skipped.
 */
export const parseRiscvAttributes = (
  bytes: Uint8Array,
  littleEndian: boolean,
): Result<string | null, string> => {
  if (bytes.length === 0 || bytes[0] !== FORMAT_VERSION)
    return err("unsupported RISC-V attribute section format version");
  const section = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const reader = new BinaryReader(section, littleEndian, "RISC-V attributes");
  const readString = (
    offset: number,
    end: number,
  ): { readonly value: string; readonly next: number } | undefined => {
    const field = section.subarray(offset, end);
    const stop = field.indexOf(0);
    return stop < 0
      ? undefined
      : { value: field.toString("latin1", 0, stop), next: offset + stop + 1 };
  };

  let arch: string | null = null;
  let vendorSeen = false;
  let position = 1;
  while (position < bytes.length) {
    if (bytes.length - position < 4)
      return err("truncated RISC-V attribute subsection length");
    const length = reader.u32(position);
    if (length < 4 || length > bytes.length - position)
      return err("RISC-V attribute subsection length does not fit the section");
    const end = position + length;
    const vendor = readString(position + 4, end);
    if (vendor === undefined)
      return err("unterminated RISC-V attribute vendor name");
    if (vendor.value !== "riscv")
      return err(
        "RISC-V ELF declares non-riscv vendor attributes that REA does not inspect",
      );
    if (vendorSeen) return err("duplicate riscv vendor attribute subsections");
    vendorSeen = true;

    let cursor = vendor.next;
    while (cursor < end) {
      const scopeStart = cursor;
      const scope = readElfAttributeUleb(bytes, cursor, end);
      if (scope === undefined)
        return err("malformed RISC-V attribute scope tag");
      if (scope.value !== TAG_FILE)
        return err(
          scope.value === TAG_SECTION || scope.value === TAG_SYMBOL
            ? "RISC-V attributes scoped to sections or symbols are not inspected by REA"
            : `unknown RISC-V attribute scope tag ${scope.value}`,
        );
      if (end - scope.next < 4)
        return err("truncated RISC-V attribute scope length");
      const scopeLength = reader.u32(scope.next);
      if (
        scopeLength < scope.next + 4 - scopeStart ||
        scopeLength > end - scopeStart
      )
        return err("RISC-V attribute scope length does not fit its subsection");
      const scopeEnd = scopeStart + scopeLength;
      cursor = scope.next + 4;
      while (cursor < scopeEnd) {
        const tag = readElfAttributeUleb(bytes, cursor, scopeEnd);
        if (tag === undefined) return err("malformed RISC-V attribute tag");
        if (tag.value % 2 === 1) {
          const value = readString(tag.next, scopeEnd);
          if (value === undefined)
            return err(
              `unterminated string value for RISC-V attribute tag ${tag.value}`,
            );
          if (tag.value === TAG_RISCV_ARCH) {
            if (arch !== null)
              return err("duplicate RISC-V Tag_RISCV_arch attributes");
            arch = value.value;
          }
          cursor = value.next;
        } else {
          const value = readElfAttributeUleb(bytes, tag.next, scopeEnd);
          if (value === undefined)
            return err(
              `malformed integer value for RISC-V attribute tag ${tag.value}`,
            );
          cursor = value.next;
        }
        // An uninterpreted value must fit the scope before applicability is checked.
        if (tag.value % 128 < 64 && !KNOWN_RISCV_ATTRIBUTE_TAGS.has(tag.value))
          return err(`unknown mandatory RISC-V attribute tag ${tag.value}`);
      }
    }
    position = end;
  }
  return ok(arch);
};

const ISA_BASE = /^rv(32|64)([ie])(?:\d+p\d+)?$/u;
const ISA_EXTENSION = /^([a-z][a-z0-9]*?)(?:\d+p\d+)?$/u;

/**
 * Interpret a `Tag_RISCV_arch` string in the psABI's canonical form, such as
 * `rv32i2p1_m2p0_c2p0_zicsr2p0`: a base, then one underscore before each
 * extension, each with an optional `<major>p<minor>` version. A string in
 * another form keeps its raw value and stays unavailable.
 */
export const riscvIsaDeclaration = (arch: string): RiscvIsaDeclaration => {
  const unavailable = (reason: string): RiscvIsaDeclaration => ({
    status: "unavailable",
    reason,
    arch,
  });
  const [first = "", ...rest] = arch.split("_");
  const base = ISA_BASE.exec(first);
  if (base === null)
    return unavailable(
      "Tag_RISCV_arch does not begin with a canonical rv32/rv64 I or E base",
    );
  const extensions = new Set<string>();
  for (const token of rest) {
    const name = ISA_EXTENSION.exec(token)?.[1];
    if (name === undefined)
      return unavailable(
        `Tag_RISCV_arch contains a non-canonical extension token "${token}"`,
      );
    if (extensions.has(name))
      return unavailable(`Tag_RISCV_arch declares extension ${name} twice`);
    extensions.add(name);
  }
  return {
    status: "declared",
    arch,
    xlen: base[1] === "32" ? 32 : 64,
    base: base[2] === "e" ? "e" : "i",
    extensions: [...extensions],
  };
};

/**
 * Find the image's `SHT_RISCV_ATTRIBUTES` section during a section-table pass,
 * then interpret it. Every section header is examined, so an absent declaration
 * is observed, not assumed; two attribute sections leave it unavailable.
 */
const riscvIsaCollector = () => {
  let attributes:
    | { readonly offset: bigint; readonly size: bigint }
    | undefined;
  let duplicated = false;
  return {
    visit(section: ElfSectionHeader): void {
      if (section.type !== SHT_RISCV_ATTRIBUTES) return;
      if (attributes !== undefined) duplicated = true;
      else attributes = { offset: section.offset, size: section.size };
    },
    *finish(
      little: boolean,
      fileSize: number,
    ): Generator<ElfDeclarationRead, RiscvIsaDeclaration, Buffer> {
      if (duplicated)
        return unavailable(
          "the image has more than one RISC-V attribute section",
        );
      if (attributes === undefined) return { status: "absent" };
      if (
        attributes.size === 0n ||
        attributes.size > BigInt(RISCV_ATTRIBUTES_MAX_BYTES)
      )
        return unavailable(
          `RISC-V attribute section size ${String(attributes.size)} is outside REA's inspected bound of ${RISCV_ATTRIBUTES_MAX_BYTES} bytes`,
        );
      if (attributes.offset > BigInt(fileSize) - attributes.size)
        return unavailable("RISC-V attribute section lies outside the file");
      const size = Number(attributes.size);
      const bytes = yield { offset: Number(attributes.offset), size };
      if (bytes.length !== size)
        return unavailable("truncated RISC-V attribute section");
      const arch = parseRiscvAttributes(bytes, little);
      if (!arch.ok) return unavailable(arch.error);
      return arch.value === null
        ? { status: "absent" }
        : riscvIsaDeclaration(arch.value);
    },
  };
};

const unavailable = (reason: string): RiscvIsaDeclaration => ({
  status: "unavailable",
  reason,
});

/**
 * The RISC-V declarations the section table makes, from one pass over it: the
 * ISA, and when requested (`ET_EXEC` and `ET_DYN`) the section overlap. The
 * caller satisfies each read from its own descriptor.
 */
export function* readRiscvElfDeclarations(
  prefix: Buffer,
  fileSize: number,
  options: { readonly sectionOverlap: boolean },
): Generator<
  ElfDeclarationRead,
  {
    readonly isa: RiscvIsaDeclaration;
    readonly sectionOverlap?: ElfSectionOverlap;
  },
  Buffer
> {
  const isa = riscvIsaCollector();
  const overlap = options.sectionOverlap
    ? elfSectionOverlapCollector()
    : undefined;
  const visited = yield* visitElfSectionHeaders(
    prefix,
    fileSize,
    (section, index, tables) => {
      isa.visit(section);
      overlap?.visit(section, index, tables);
      return undefined;
    },
  );
  if (!visited.ok)
    return {
      isa: unavailable(visited.error),
      ...(overlap === undefined
        ? {}
        : {
            sectionOverlap: {
              status: "unavailable",
              reason: visited.error,
            },
          }),
    };
  const little = visited.value.header.byteOrder === "little";
  const declared = yield* isa.finish(little, fileSize);
  return overlap === undefined
    ? { isa: declared }
    : { isa: declared, sectionOverlap: yield* overlap.finish(fileSize) };
}

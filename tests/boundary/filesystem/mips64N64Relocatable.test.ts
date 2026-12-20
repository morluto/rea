import { describe, expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import {
  ghidraMipsLanguageOverride,
  ghidraMipsProfileParameters,
  ghidraMipsUnsupportedReason,
} from "../../../src/ghidra/GhidraMipsProfile.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

enum Elf64 {
  HeaderBytes = 64,
  SectionBytes = 64,
  Sections = 3,
  AttributesOffset = 64,
  StringsOffset = 80,
  TableOffset = 112,
  TypeRel = 1,
  TypeExec = 2,
  MachineMips = 8,
  SectionGnuAttributes = 0x6ffffff5,
  SectionStrings = 3,
}

enum Flags {
  Arch64R2NoReorder = 0x80000001,
  Arch64 = 0x60000000,
  Octeon2 = 0x808d0001,
  OcteonAbi2 = 0x808d0021,
  Arch32R2 = 0x70000001,
}

const strings = Buffer.from("\0.gnu.attributes\0.shstrtab\0", "latin1");

const attributes = (fpAbi: number, little: boolean): Buffer => {
  const bytes = Buffer.alloc(16);
  const u32 = (value: number, offset: number) =>
    little
      ? bytes.writeUInt32LE(value, offset)
      : bytes.writeUInt32BE(value, offset);
  bytes[0] = 0x41;
  u32(15, 1);
  bytes.write("gnu\0", 5, "latin1");
  bytes[9] = 1;
  u32(7, 10);
  bytes.set([4, fpAbi], 14);
  return bytes;
};

const elf64 = (options: {
  readonly little: boolean;
  readonly flags: number;
  readonly type?: number;
  readonly fpAbi?: number;
}): Buffer => {
  const { little, flags, type = Elf64.TypeRel, fpAbi = 3 } = options;
  const bytes = Buffer.alloc(
    Elf64.TableOffset + Elf64.Sections * Elf64.SectionBytes,
  );
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, little ? 1 : 2, 1]);
  const u16 = (value: number, offset: number) =>
    little
      ? bytes.writeUInt16LE(value, offset)
      : bytes.writeUInt16BE(value, offset);
  const u32 = (value: number, offset: number) =>
    little
      ? bytes.writeUInt32LE(value, offset)
      : bytes.writeUInt32BE(value, offset);
  const u64 = (value: number, offset: number) =>
    little
      ? bytes.writeBigUInt64LE(BigInt(value), offset)
      : bytes.writeBigUInt64BE(BigInt(value), offset);
  u16(type, 16);
  u16(Elf64.MachineMips, 18);
  u32(1, 20);
  u64(Elf64.TableOffset, 40);
  u32(flags >>> 0, 48);
  u16(Elf64.HeaderBytes, 52);
  u16(Elf64.SectionBytes, 58);
  u16(Elf64.Sections, 60);
  u16(Elf64.SectionStrings - 1, 62);
  attributes(fpAbi, little).copy(bytes, Elf64.AttributesOffset);
  strings.copy(bytes, Elf64.StringsOffset);
  const section = (
    index: number,
    name: number,
    sectionType: number,
    offset: number,
    size: number,
  ) => {
    const at = Elf64.TableOffset + index * Elf64.SectionBytes;
    u32(name, at);
    u32(sectionType, at + 4);
    u64(offset, at + 24);
    u64(size, at + 32);
    u64(1, at + 48);
  };
  section(1, 1, Elf64.SectionGnuAttributes, Elf64.AttributesOffset, 16);
  section(2, 17, Elf64.SectionStrings, Elf64.StringsOffset, strings.length);
  return bytes;
};

const resolve = async (bytes: Buffer) => {
  const path = await createTestTempFile("rea-mips64-", "module.ko", bytes);
  const result = await parseBinaryTarget(path);
  if (!result.ok) throw result.error;
  if (
    result.value.kind !== "executable" ||
    result.value.architecture !== "mips"
  )
    throw new Error("Expected a resolved MIPS executable");
  return result.value;
};

describe("MIPS64 n64 relocatable admission", () => {
  it.each([
    ["octeon2", false, Flags.Octeon2, "MIPS:BE:64:octeon"],
    ["generic", false, Flags.Arch64R2NoReorder, "MIPS:BE:64:default"],
    ["generic", false, Flags.Arch64, "MIPS:BE:64:default"],
    ["generic", true, Flags.Arch64R2NoReorder, "MIPS:LE:64:default"],
  ] as const)(
    "pins the %s language (little=%s, flags=%s)",
    async (variant, little, flags, language) => {
      const target = await resolve(elf64({ little, flags }));
      expect(target.mips).toMatchObject({
        elfClass: 64,
        abiFlags: null,
        gnuAttributes: { fpAbi: 3, msa: null },
      });
      expect(ghidraMipsUnsupportedReason(target)).toBeNull();
      expect(ghidraMipsLanguageOverride(target)).toEqual({
        languageId: language,
        compilerSpecId: "default",
      });
      expect(ghidraMipsProfileParameters(target)).toMatchObject({
        mips_support_lane: `elf64-rel-n64-${variant}`,
        mips_abi_basis: "inferred-n64-assumption",
        mips_fp_abi_basis: "gnu-attribute",
      });
    },
  );

  it.each([
    ["little-endian Octeon2", { little: true, flags: Flags.Octeon2 }],
    [
      "an executable",
      { little: false, flags: Flags.Octeon2, type: Elf64.TypeExec },
    ],
    ["n32", { little: false, flags: Flags.OcteonAbi2 }],
    ["MIPS32 flags", { little: false, flags: Flags.Arch32R2 }],
  ])("refuses %s", async (_name, options) => {
    const target = await resolve(elf64(options));
    expect(ghidraMipsUnsupportedReason(target)).toContain(
      "admits ELF64 only as an n64 relocatable object",
    );
    expect(ghidraMipsLanguageOverride(target)).toBeUndefined();
  });

  it.each([
    [1, "double"],
    [5, "FPXX"],
  ])("refuses a GNU %s-float declaration (%s)", async (fpAbi) => {
    const target = await resolve(
      elf64({ little: false, flags: Flags.Octeon2, fpAbi }),
    );
    expect(ghidraMipsUnsupportedReason(target)).toContain("soft-float");
    expect(ghidraMipsLanguageOverride(target)).toBeUndefined();
  });
});

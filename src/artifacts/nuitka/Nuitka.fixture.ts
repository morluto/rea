/** Synthetic Nuitka fixture entry point.
 *
 * Carrier vocabulary and PE carrier builders live here (artifacts layer);
 * the KAX/KAY stream byte builders are pure domain bytes and live in
 * `../../domain/nuitka/NuitkaStream.fixture.ts`, re-exported so callers
 * keep one import site. Fixtures prove reader boundary and fail-closed
 * behavior only, not that real Nuitka accepts the product.
 */
import { peResourceFixture } from "../../domain/pe/peResources.fixture.js";
import {
  carrierRegionBytes,
  elfRoDataRegionBytes,
  NUITKA_KAY_MAGIC,
  NUITKA_ZSTD_FRAME_MAGIC,
} from "../../domain/nuitka/NuitkaStream.fixture.js";

export * from "../../domain/nuitka/NuitkaStream.fixture.js";

const PE_HEADER_BYTES = 0x400;

/** KAY per-file stream whose declared frame fails to decompress: the carrier
 * locator accepts the framing, the classifier's head probe refuses it. */
export const corruptKayPerFilePayload = (): Buffer => {
  const frame = Buffer.concat([
    NUITKA_ZSTD_FRAME_MAGIC,
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(4n);
  const frameLength = Buffer.alloc(4);
  frameLength.writeUInt32LE(frame.length);
  return Buffer.concat([
    NUITKA_KAY_MAGIC,
    Buffer.from("one.bin\0", "latin1"),
    Buffer.from([0]),
    size,
    frameLength,
    frame,
    Buffer.from([0]),
  ]);
};

/**
 * Minimal PE64 image with one file-backed `.rdata` section: the
 * real Windows carrier. RVA equals the raw file offset so section
 * mapping stays trivial for the locator under test.
 */
export const peRdataCarrier = (
  payload: Buffer,
  context: { readonly before?: Buffer; readonly after?: Buffer } = {},
  options: {
    readonly coffCharacteristics?: number;
    /** Override the declared SizeOfHeaders the fixture writes. */
    readonly sizeOfHeaders?: number;
  } = {},
): { readonly bytes: Buffer; readonly payloadOffset: number } => {
  const section = carrierRegionBytes(payload, context);
  const coffAt = 0x80 + 4;
  const optionalAt = coffAt + 20;
  const optionalSize = 240;
  const sectionHeaderAt = optionalAt + optionalSize;
  const rawSize = Math.ceil(section.length / 512) * 512;
  const sectionRva = PE_HEADER_BYTES;
  const bytes = Buffer.alloc(sectionRva + rawSize);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(0x80, 60);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE(0x8664, coffAt);
  bytes.writeUInt16LE(1, coffAt + 2);
  bytes.writeUInt16LE(options.coffCharacteristics ?? 0, coffAt + 18);
  bytes.writeUInt16LE(optionalSize, 0x80 + 20);
  bytes.writeUInt16LE(0x20b, optionalAt);
  bytes.writeUInt32LE(options.sizeOfHeaders ?? sectionRva, optionalAt + 60);
  bytes.writeUInt32LE(0, optionalAt + 108);
  bytes.write(".rdata", sectionHeaderAt, "ascii");
  bytes.writeUInt32LE(section.length, sectionHeaderAt + 8);
  bytes.writeUInt32LE(sectionRva, sectionHeaderAt + 12);
  bytes.writeUInt32LE(rawSize, sectionHeaderAt + 16);
  bytes.writeUInt32LE(sectionRva, sectionHeaderAt + 20);
  section.copy(bytes, sectionRva);
  return { bytes, payloadOffset: sectionRva + (context.before?.length ?? 0) };
};

/** PE with an `RT_RCDATA` type 10 / ID 27 resource (≤4.0.8 carrier). */
export const peResource27Carrier = (payload: Buffer): Buffer =>
  peResourceFixture(false, [{ type: 10, name: 27, language: 1033, payload }])
    .bytes;

/** PE with an `RT_RCDATA` type 10 / ID 3 resource: the ≤4.0.8 Windows
 * module constants-blob carrier (absent from 4.1.3+ builds). */
export const peResource3Carrier = (payload: Buffer): Buffer =>
  peResourceFixture(false, [{ type: 10, name: 3, language: 1033, payload }])
    .bytes;

/** PE whose `.rsrc` has no type 10 at all (4.3.5 observation). */
export const peWithoutResources = (): Buffer =>
  peResourceFixture(false, [
    { type: 16, name: 1, language: 1033, payload: Buffer.from("VERSION") },
    { type: 24, name: 1, language: 1033, payload: Buffer.from("MANIFEST") },
  ]).bytes;

// ---- Complete ELF/Mach-O/fat/PE-certificate carriers.
// Minimal but structurally valid
// images so the locator can walk real header tables. ----

const ELF_HEADER_BYTES = 64;
const ELF_SECTION_HEADER_BYTES = 64;
const ELF_SHT_PROGBITS = 1;
const ELF_SHF_ALLOC = 2;
const ELF_MACHINE_ARM64 = 0xb7;
const ELF_MACHINE_X64 = 0x3e;
const ELF_MACHINE_I386 = 3;

/**
 * Minimal ELF32 little-endian executable laying out `.rodata` like
 * `elfRoDataCarrier`; `interpreter` adds the one PT_INTERP program header
 * that tells a PIE from a shared library.
 */
export const elf32RoDataCarrier = (
  payload: Buffer,
  options: { readonly elfType?: number; readonly interpreter?: boolean } = {},
): { readonly bytes: Buffer; readonly payloadOffset: number } => {
  const headerBytes = 52;
  const sectionHeaderBytes = 40;
  const programHeaderBytes = 32;
  const phnum = options.interpreter === true ? 1 : 0;
  const phoff = headerBytes;
  const shstrtab = Buffer.from("\0.rodata\0.shstrtab\0", "binary");
  const shstrtabOffset = headerBytes + phnum * programHeaderBytes;
  const rodataOffset = shstrtabOffset + 32;
  const region = elfRoDataRegionBytes(payload, "arm64");
  const shoff = rodataOffset + region.length;
  const bytes = Buffer.alloc(shoff + 3 * sectionHeaderBytes);
  bytes.set(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]), 0);
  bytes.writeUInt16LE(options.elfType ?? 2, 16);
  bytes.writeUInt16LE(ELF_MACHINE_I386, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt32LE(phnum === 0 ? 0 : phoff, 28);
  bytes.writeUInt32LE(shoff, 32);
  bytes.writeUInt16LE(headerBytes, 40);
  bytes.writeUInt16LE(programHeaderBytes, 42);
  bytes.writeUInt16LE(phnum, 44);
  bytes.writeUInt16LE(sectionHeaderBytes, 46);
  bytes.writeUInt16LE(3, 48);
  bytes.writeUInt16LE(2, 50);
  if (phnum !== 0) bytes.writeUInt32LE(3, phoff);
  bytes.set(shstrtab, shstrtabOffset);
  region.copy(bytes, rodataOffset);
  const writeSection = (
    index: number,
    name: number,
    type: number,
    offset: number,
    size: number,
  ): void => {
    const at = shoff + index * sectionHeaderBytes;
    bytes.writeUInt32LE(name, at);
    bytes.writeUInt32LE(type, at + 4);
    bytes.writeUInt32LE(offset, at + 16);
    bytes.writeUInt32LE(size, at + 20);
  };
  writeSection(1, 1, ELF_SHT_PROGBITS, rodataOffset, region.length);
  writeSection(2, 9, 3, shstrtabOffset, shstrtab.length);
  return {
    bytes,
    payloadOffset: rodataOffset + region.length - payload.length,
  };
};

/**
 * Minimal ELF64 executable with a file-backed `.rodata` section holding
 * the section-start prefix, the payload (arm64 +8 / x64 +16 behind the
 * section start) and non-zero trailing carrier constants; the
 * last 8 file bytes are zero as in every real product.
 */
export const elfRoDataCarrier = (
  payload: Buffer,
  architecture: "arm64" | "x64" = "arm64",
  options: { readonly elfType?: number } = {},
): { readonly bytes: Buffer; readonly payloadOffset: number } => {
  const shstrtab = Buffer.from("\0.rodata\0.shstrtab\0", "binary");
  const shstrtabOffset = ELF_HEADER_BYTES;
  const rodataOffset = shstrtabOffset + 32; // aligned to 8/16 alike
  const region = elfRoDataRegionBytes(payload, architecture);
  const shoff = rodataOffset + region.length;
  const bytes = Buffer.alloc(shoff + 3 * ELF_SECTION_HEADER_BYTES);
  bytes.set(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), 0);
  bytes.writeUInt16LE(options.elfType ?? 2, 16); // e_type EXEC by default
  bytes.writeUInt32LE(1, 20); // e_version EV_CURRENT
  bytes.writeUInt16LE(
    architecture === "arm64" ? ELF_MACHINE_ARM64 : ELF_MACHINE_X64,
    18,
  );
  bytes.writeUInt16LE(ELF_HEADER_BYTES, 52); // e_ehsize
  bytes.writeUInt16LE(ELF_SECTION_HEADER_BYTES, 58); // e_shentsize
  bytes.writeUInt16LE(3, 60); // e_shnum
  bytes.writeUInt16LE(2, 62); // e_shstrndx
  bytes.writeBigUInt64LE(BigInt(shoff), 40); // e_shoff
  bytes.set(shstrtab, shstrtabOffset);
  region.copy(bytes, rodataOffset);
  const writeSection = (
    index: number,
    name: number,
    type: number,
    flags: bigint,
    offset: number,
    size: number,
    align: number,
  ): void => {
    const at = shoff + index * ELF_SECTION_HEADER_BYTES;
    bytes.writeUInt32LE(name, at);
    bytes.writeUInt32LE(type, at + 4);
    bytes.writeBigUInt64LE(flags, at + 8);
    bytes.writeBigUInt64LE(BigInt(offset), at + 24);
    bytes.writeBigUInt64LE(BigInt(size), at + 32);
    bytes.writeBigUInt64LE(BigInt(align), at + 48);
  };
  writeSection(0, 0, 0, 0n, 0, 0, 0);
  writeSection(
    1,
    1,
    ELF_SHT_PROGBITS,
    BigInt(ELF_SHF_ALLOC),
    rodataOffset,
    region.length,
    8,
  );
  writeSection(2, 9, 3, 0n, shstrtabOffset, shstrtab.length, 1);
  return {
    bytes,
    payloadOffset: rodataOffset + 8 + (architecture === "x64" ? 8 : 0),
  };
};

const MACHO_HEADER_BYTES = 32;
const MACHO_LC_SEGMENT_64 = 0x19;
const MACHO_SEGMENT_COMMAND_BYTES = 72;
const MACHO_SECTION_COMMAND_BYTES = 80;
export const MACHO_CPUTYPE_ARM64 = 0x100000c;
export const MACHO_CPUTYPE_X64 = 0x1000007;

/**
 * Minimal Mach-O 64 executable with one `__TEXT,__const` section whose
 * data holds carrier constants before the payload and 8 zero bytes after
 * it (real macOS onefile shape; no trailer length field).
 */
export const machoConstCarrier = (
  payload: Buffer,
  cpuType:
    | typeof MACHO_CPUTYPE_ARM64
    | typeof MACHO_CPUTYPE_X64 = MACHO_CPUTYPE_ARM64,
  options: { readonly filetype?: number } = {},
): { readonly bytes: Buffer; readonly payloadOffset: number } => {
  const leading = Buffer.alloc(64, 0xab);
  const sectionData = Buffer.concat([leading, payload, Buffer.alloc(8, 0)]);
  const sectionDataOffset =
    MACHO_HEADER_BYTES +
    MACHO_SEGMENT_COMMAND_BYTES +
    MACHO_SECTION_COMMAND_BYTES;
  const cmdsize = MACHO_SEGMENT_COMMAND_BYTES + MACHO_SECTION_COMMAND_BYTES;
  const bytes = Buffer.alloc(sectionDataOffset + sectionData.length);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpuType, 4);
  bytes.writeUInt32LE(options.filetype ?? 2, 12); // MH_EXECUTE by default
  bytes.writeUInt32LE(1, 16); // ncmds
  bytes.writeUInt32LE(cmdsize, 20); // sizeofcmds
  bytes.writeUInt32LE(MACHO_LC_SEGMENT_64, 32);
  bytes.writeUInt32LE(cmdsize, 36);
  bytes.write("__TEXT", 40, "ascii"); // segname
  bytes.writeBigUInt64LE(BigInt(sectionDataOffset), 56); // vmaddr
  bytes.writeBigUInt64LE(BigInt(sectionData.length), 64); // vmsize
  bytes.writeBigUInt64LE(BigInt(sectionDataOffset), 72); // fileoff
  bytes.writeBigUInt64LE(BigInt(sectionData.length), 80); // filesize
  bytes.writeUInt32LE(1, 96); // nsects
  bytes.write("__const", 104, "ascii"); // sectname
  bytes.write("__TEXT", 120, "ascii"); // section segname
  bytes.writeBigUInt64LE(BigInt(sectionData.length), 144); // section size
  bytes.writeUInt32LE(sectionDataOffset, 152); // section offset
  sectionData.copy(bytes, sectionDataOffset);
  return { bytes, payloadOffset: sectionDataOffset + leading.length };
};

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_ARCH_BYTES = 20;
const FAT_ALIGN = 8;

/**
 * Fat (universal) Mach-O container: each slice keeps its own independent
 * `__const` image (x86_64 cputype 0x1000007, arm64 0x100000c;
 * per-slice candidates, never merged across slices).
 */
export const fatMachoCarrier = (
  slices: readonly {
    readonly cpuType: typeof MACHO_CPUTYPE_ARM64 | typeof MACHO_CPUTYPE_X64;
    /** Fat-table CPU subtype; it sits at file byte 12, where a thin Mach-O
     * header keeps its filetype, so a test can make the two disagree. */
    readonly cpuSubtype?: number;
    readonly image: Buffer;
  }[],
  options: { readonly fat64?: boolean; readonly swapped?: boolean } = {},
): { readonly bytes: Buffer; readonly sliceOffsets: readonly number[] } => {
  // FAT64 widens the arch record to 32 bytes with 64-bit offset and size and
  // spells the magic CA FE BA BF; the record layout otherwise matches. A
  // swapped container writes the whole table little-endian, so its subtype
  // word reads back like a thin little-endian Mach-O header at that offset.
  const fat64 = options.fat64 === true;
  const swapped = options.swapped === true;
  const archBytes = fat64 ? 32 : FAT_ARCH_BYTES;
  const headerSize = 8 + slices.length * archBytes;
  const offsets: number[] = [];
  // Slices honor the declared alignment exponent (2^12 pages, as in real
  // universal binaries); the table itself packs at 8 bytes.
  let cursor = Math.ceil(headerSize / FAT_ALIGN) * FAT_ALIGN;
  for (const slice of slices) {
    cursor = Math.ceil(cursor / (1 << 12)) * (1 << 12);
    offsets.push(cursor);
    cursor += slice.image.length;
  }
  const bytes = Buffer.alloc(Math.max(cursor, headerSize));
  const writeU32 = (value: number, at: number): void => {
    if (swapped) bytes.writeUInt32LE(value, at);
    else bytes.writeUInt32BE(value, at);
  };
  const writeU64 = (value: bigint, at: number): void => {
    if (swapped) bytes.writeBigUInt64LE(value, at);
    else bytes.writeBigUInt64BE(value, at);
  };
  writeU32(fat64 ? FAT_MAGIC_64 : FAT_MAGIC, 0);
  writeU32(slices.length, 4);
  slices.forEach((slice, index) => {
    const at = 8 + index * archBytes;
    writeU32(slice.cpuType, at);
    writeU32(slice.cpuSubtype ?? 0, at + 4); // cpusubtype
    if (fat64) {
      writeU64(BigInt(offsets[index] ?? 0), at + 8);
      writeU64(BigInt(slice.image.length), at + 16);
      writeU32(12, at + 24); // align (2^12)
      writeU32(0, at + 28); // reserved
      return;
    }
    writeU32(offsets[index] ?? 0, at + 8);
    writeU32(slice.image.length, at + 12);
    writeU32(12, at + 16); // align (2^12)
  });
  slices.forEach((slice, index) => {
    (slice.image as Buffer).copy(bytes, offsets[index] ?? 0);
  });
  return { bytes, sliceOffsets: offsets };
};

const WIN_CERTIFICATE_HEADER_BYTES = 8;
const WIN_CERTIFICATE_REVISION_2008 = 0x0200;
const WIN_CERTIFICATE_TYPE_PKCS7 = 0x0002;
const PE_SECURITY_DIRECTORY_AT = 0x80 + 4 + 20 + 112 + 4 * 8;
const CERTIFICATE_ALIGN = 8;

/**
 * Signed PE: `peRdataCarrier` image extended by a trailing
 * `WIN_CERTIFICATE` structure (dwLength 8-byte aligned, wRevision 0x0200,
 * wCertificateType 0x0002) with the security directory pointing at it.
 * The payload sits strictly before the certificate offset.
 */
export const peCertificateCarrier = (
  payload: Buffer,
  options: {
    readonly certificateLengthOverride?: number;
    readonly securityOffsetOverride?: number;
  } = {},
): {
  readonly bytes: Buffer;
  readonly payloadOffset: number;
  readonly certificateOffset: number;
} => {
  const base = peRdataCarrier(payload);
  const certificateOffset = base.bytes.length;
  const certificateLength =
    Math.ceil((WIN_CERTIFICATE_HEADER_BYTES + 64) / CERTIFICATE_ALIGN) *
    CERTIFICATE_ALIGN;
  const bytes = Buffer.concat([base.bytes, Buffer.alloc(certificateLength)]);
  const declaredLength = options.certificateLengthOverride ?? certificateLength;
  bytes.writeUInt32LE(declaredLength, certificateOffset);
  bytes.writeUInt16LE(WIN_CERTIFICATE_REVISION_2008, certificateOffset + 4);
  bytes.writeUInt16LE(WIN_CERTIFICATE_TYPE_PKCS7, certificateOffset + 6);
  bytes.fill(0x77, certificateOffset + WIN_CERTIFICATE_HEADER_BYTES);
  bytes.writeUInt32LE(
    options.securityOffsetOverride ?? certificateOffset,
    PE_SECURITY_DIRECTORY_AT,
  );
  bytes.writeUInt32LE(declaredLength, PE_SECURITY_DIRECTORY_AT + 4);
  return {
    bytes,
    payloadOffset: base.payloadOffset,
    certificateOffset,
  };
};

/**
 * Tail-appended carrier: payload followed by its u64 length. Real 4.3.5
 * products on all three platforms never use this shape (trailing 8 bytes
 * are zero), so it exercises the self-describing trailer
 * strip and its rejection paths.
 */
export const appendedTailCarrier = (
  payload: Buffer,
  trailerOverride?: bigint,
): { readonly bytes: Buffer; readonly payloadOffset: number } => {
  const host = Buffer.alloc(64, 0x90);
  const payloadOffset = host.length;
  const trailer = trailerOverride ?? BigInt(payload.length);
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(trailer);
  return {
    bytes: Buffer.concat([host, payload, bytes]),
    payloadOffset,
  };
};

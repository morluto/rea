import {
  BinaryFormatFailure,
  hasElfMagic,
  BinaryReader,
} from "./binaryContainer.js";
import type {
  BinaryArchitecture,
  RawOnlyArchitecture,
} from "./binaryTargetTypes.js";
import { err, ok, type Result } from "./result.js";

type ElfArchitecture = Exclude<
  BinaryArchitecture,
  RawOnlyArchitecture | "arm64_32"
>;

export interface ElfHeaderFacts {
  readonly elfClass: 32 | 64;
  readonly byteOrder: "little" | "big";
  readonly headerSize: number;
  readonly machine: number;
  readonly type: number;
  readonly flags: number;
  readonly osAbi: number;
  readonly version: number;
  readonly abiVersion: number;
}

export interface ElfFixedHeader extends Omit<ElfHeaderFacts, "version"> {
  readonly architecture: ElfArchitecture | null;
}

export const elfFixedHeaderWidth = (bits: 32 | 64): 52 | 64 =>
  bits === 32 ? 52 : 64;

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;

const elfMagicMismatch = (bytes: Buffer): string | undefined =>
  (
    bytes.length >= ELF_MAGIC.length
      ? !hasElfMagic(bytes)
      : bytes.some((byte, index) => byte !== ELF_MAGIC[index])
  )
    ? "not an ELF image"
    : undefined;

export const ELF_IDENTIFICATION_BYTES = 16;

const truncatedHeaderMessage = (
  elfClass: 32 | 64,
  minimumSize: number,
  totalBytes: number,
) =>
  `truncated ELF header: an ELF${elfClass} header needs ${minimumSize} bytes; the file has ${totalBytes}`;

export const readElfHeaderLayout = (
  bytes: Buffer,
  totalBytes: number,
): Result<
  { elfClass: 32 | 64; littleEndian: boolean; minimumSize: 52 | 64 },
  BinaryFormatFailure
> => {
  const mismatch = elfMagicMismatch(bytes);
  if (mismatch !== undefined)
    return err(
      new BinaryFormatFailure("unrecognized", mismatch, { format: "elf" }),
    );
  if (bytes.length < ELF_IDENTIFICATION_BYTES)
    return err(
      new BinaryFormatFailure("truncated", "ELF identification is truncated", {
        format: "elf",
        field: "identification",
        offset: 0,
        extent: {
          availableBytes: bytes.length,
          requiredBytes: ELF_IDENTIFICATION_BYTES,
        },
      }),
    );
  const classByte = bytes[4];
  if (classByte !== 1 && classByte !== 2)
    return err(
      new BinaryFormatFailure("malformed", "unsupported ELF class", {
        format: "elf",
      }),
    );
  const dataByte = bytes[5];
  if (dataByte !== 1 && dataByte !== 2)
    return err(
      new BinaryFormatFailure("malformed", "unsupported ELF endianness", {
        format: "elf",
      }),
    );
  if (bytes[6] !== 1)
    return err(
      new BinaryFormatFailure(
        "malformed",
        "unsupported ELF identification version",
        { format: "elf" },
      ),
    );
  const elfClass = classByte === 1 ? 32 : 64;
  const minimumSize = elfFixedHeaderWidth(elfClass);
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < bytes.length ||
    totalBytes < minimumSize
  )
    return err(
      new BinaryFormatFailure(
        "truncated",
        truncatedHeaderMessage(elfClass, minimumSize, totalBytes),
        {
          format: "elf",
          field: "header",
          offset: 0,
          ...(totalBytes >= bytes.length &&
          totalBytes < minimumSize &&
          Number.isSafeInteger(totalBytes)
            ? {
                extent: {
                  availableBytes: totalBytes,
                  requiredBytes: minimumSize,
                },
              }
            : {}),
        },
      ),
    );
  return ok({ elfClass, littleEndian: dataByte === 1, minimumSize });
};

export const readElfHeaderFacts = (
  bytes: Buffer,
  totalBytes = bytes.length,
): Result<ElfHeaderFacts, BinaryFormatFailure> => {
  const layout = readElfHeaderLayout(bytes, totalBytes);
  if (!layout.ok) return layout;
  const { elfClass, littleEndian, minimumSize } = layout.value;
  if (bytes.length < minimumSize)
    return err(
      new BinaryFormatFailure(
        "truncated",
        truncatedHeaderMessage(elfClass, minimumSize, totalBytes),
        {
          format: "elf",
          field: "header",
          offset: 0,
          extent: {
            availableBytes: bytes.length,
            requiredBytes: minimumSize,
          },
        },
      ),
    );
  const reader = new BinaryReader(bytes, littleEndian, "elf");
  const machine = reader.u16(18);
  const headerSize = reader.u16(elfClass === 32 ? 40 : 52);
  return ok({
    elfClass,
    byteOrder: littleEndian ? "little" : "big",
    headerSize,
    machine,
    type: reader.u16(16),
    flags: reader.u32(elfClass === 32 ? 36 : 48),
    osAbi: bytes[7]!,
    version: reader.u32(20),
    abiVersion: bytes[8]!,
  });
};

export const readElfFixedHeader = (
  bytes: Buffer,
  totalBytes = bytes.length,
): Result<ElfFixedHeader, string> => {
  const parsed = readElfHeaderFacts(bytes, totalBytes);
  return parsed.ok
    ? admitElfFixedHeaderFacts(parsed.value, totalBytes)
    : err(parsed.error.message);
};

export const admitElfFixedHeaderFacts = (
  facts: ElfHeaderFacts,
  totalBytes: number,
): Result<ElfFixedHeader, string> => {
  if (facts.version !== 1 && !(facts.machine === 190 && facts.osAbi === 0x33))
    return err("unsupported ELF header version");
  const minimumSize = elfFixedHeaderWidth(facts.elfClass);
  if (facts.headerSize < minimumSize || facts.headerSize > totalBytes)
    return err("invalid ELF header size");
  return ok({
    elfClass: facts.elfClass,
    byteOrder: facts.byteOrder,
    headerSize: facts.headerSize,
    machine: facts.machine,
    type: facts.type,
    flags: facts.flags,
    osAbi: facts.osAbi,
    abiVersion: facts.abiVersion,
    architecture: elfArchitecture(facts.machine, facts.elfClass) ?? null,
  });
};

export const elfArchitecture = (
  machine: number,
  elfClass?: 32 | 64,
): ElfArchitecture | undefined => {
  switch (machine) {
    case 3:
      return "x86";
    case 62:
      return "x86_64";
    case 8:
      return "mips";
    case 20: // EM_PPC is the 32-bit machine. Preserve machine-only inventory labels.
      return elfClass === 64 ? undefined : "powerpc";
    case 21:
      return elfClass === 64 ? "powerpc" : undefined;
    case 40:
      return "arm";
    case 164:
      return "hexagon";
    case 94:
      return "xtensa";
    case 183:
      return "arm64";
    case 243:
      return "riscv";
    case 258: // EM_LOONGARCH: XLEN, byte order and e_flags ABI modifier remain separate ELF facts.
      return "loongarch";
  }
  return undefined;
};

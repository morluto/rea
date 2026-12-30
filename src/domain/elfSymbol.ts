import { readUint16At, readUint32At, readUint64At } from "./binaryContainer.js";
import { truncatedElfRecord } from "./elfRecord.js";
import { ok } from "./result.js";

export const elfSymbolSize = (bits: 32 | 64): 16 | 24 =>
  bits === 64 ? 24 : 16;

export interface ElfSymbolFields {
  readonly name_offset: number;
  readonly binding: number;
  readonly type: number;
  readonly other: number;
  readonly section_index: number;
}

export interface ElfSymbol extends ElfSymbolFields {
  readonly value: bigint;
  readonly size: bigint;
}

export const elfNullSymbolState = (symbol: ElfSymbol) => {
  if (
    symbol.binding !== 0 ||
    symbol.type !== 0 ||
    symbol.other !== 0 ||
    symbol.section_index !== 0 ||
    symbol.value !== 0n ||
    symbol.size !== 0n
  )
    return "nonzero-fields";
  return symbol.name_offset === 0 ? "empty" : "name-only";
};

const EXPORT_BINDINGS: Readonly<
  Partial<Record<number, "global" | "weak" | "unique">>
> = {
  1: "global",
  2: "weak",
  10: "unique",
};
const EXPORT_VISIBILITIES: Readonly<
  Partial<Record<number, "default" | "protected">>
> = {
  0: "default",
  3: "protected",
};

export const elfSymbolExportBinding = (binding: number) =>
  EXPORT_BINDINGS[binding];

export const elfSymbolExportVisibility = (other: number) =>
  EXPORT_VISIBILITIES[other & 3];

export const ELF_SYMBOL_TRUNCATED_MESSAGE = "ELF symbol record is truncated";

export const readElfSymbolFieldsAt = (
  bytes: Uint8Array,
  offset: number,
  bits: 32 | 64,
  littleEndian: boolean,
): ElfSymbolFields | null => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > bytes.byteLength - elfSymbolSize(bits)
  )
    return null;
  const attributes = offset + (bits === 64 ? 4 : 12);
  const info = bytes[attributes]!;
  return {
    name_offset: readUint32At(bytes, offset, littleEndian),
    binding: info >>> 4,
    type: info & 15,
    other: bytes[attributes + 1]!,
    section_index: readUint16At(bytes, attributes + 2, littleEndian),
  };
};

export const readElfSymbolValueAt = (
  bytes: Uint8Array,
  offset: number,
  bits: 32 | 64,
  littleEndian: boolean,
): bigint =>
  bits === 64
    ? readUint64At(bytes, offset + 8, littleEndian)
    : BigInt(readUint32At(bytes, offset + 4, littleEndian));

export const readElfSymbolAt = (
  bytes: Uint8Array,
  offset: number,
  bits: 32 | 64,
  littleEndian: boolean,
): ElfSymbol | null => {
  const fields = readElfSymbolFieldsAt(bytes, offset, bits, littleEndian);
  if (fields === null) return null;
  return {
    ...fields,
    value: readElfSymbolValueAt(bytes, offset, bits, littleEndian),
    size:
      bits === 64
        ? readUint64At(bytes, offset + 16, littleEndian)
        : BigInt(readUint32At(bytes, offset + 8, littleEndian)),
  };
};

export const readElfSymbol = (
  bytes: Uint8Array,
  bits: 32 | 64,
  littleEndian: boolean,
) => {
  const symbol = readElfSymbolAt(bytes, 0, bits, littleEndian);
  return symbol === null
    ? truncatedElfRecord(ELF_SYMBOL_TRUNCATED_MESSAGE, {
        availableBytes: bytes.byteLength,
        requiredBytes: elfSymbolSize(bits),
      })
    : ok(symbol);
};

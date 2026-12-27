import { BinaryReader } from "../binaryContainer.js";
import type { KernelStoredName } from "../native/kernelSymbols.js";
import { jsonControlEscapeLength } from "../jsonStringByteLength.js";
import { decodeUtf8PreservingBomOrNull, isStrictUtf8 } from "../strictUtf8.js";

export const KALLSYMS_FORMAT = "kallsyms";
export const TOKEN_COUNT = 256;
export const DIGIT_TOKENS = Buffer.from(
  "0\x001\x002\x003\x004\x005\x006\x007\x008\x009\x00",
  "latin1",
);
export const FIRST_DIGIT_TOKEN = 48;
export const MAX_TOKEN_TABLE_BYTES = 16384;
export const MAX_TOKEN_LENGTH_SEARCH = 256;
export const MAX_NAMES_REGION_BYTES = 67_108_864;
export const MAX_ENTRY_BYTES = 0x3fff + 2;
export const SYMBOLS_PER_MARKER = 256;

export type ByteOrder = "little" | "big";

export const alignUp = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

export const alignDown = (value: number, alignment: number): number =>
  Math.floor(value / alignment) * alignment;

export const readerFor = (bytes: Buffer, order: ByteOrder): BinaryReader =>
  new BinaryReader(bytes, order === "little", KALLSYMS_FORMAT);

export const expandName = (entry: Buffer, tokens: readonly Buffer[]): Buffer =>
  Buffer.concat(Array.from(entry, (id) => tokens[id] ?? Buffer.alloc(0)));

export const readEntryLength = (
  names: Buffer,
  offset: number,
): { readonly length: number; readonly header: number } | null => {
  const first = names[offset];
  if (first === undefined) return null;
  if (first < 0x80) return { length: first, header: 1 };
  const second = names[offset + 1];
  if (second === undefined || second > 0x7f) return null;
  return { length: (first & 0x7f) | (second << 7), header: 2 };
};

export const storedKernelName = (bytes: Uint8Array): KernelStoredName => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null
    ? { text, bytes_hex: Buffer.from(bytes).toString("hex") }
    : { text };
};

const QUOTE_BYTES = 2;

export const storedNameBytes = (bytes: Uint8Array): number => {
  if (!isStrictUtf8(bytes)) return bytes.length * 2;
  let size = 0;
  for (const byte of bytes)
    size +=
      byte < 0x20
        ? jsonControlEscapeLength(byte)
        : byte === 0x22 || byte === 0x5c
          ? QUOTE_BYTES
          : 1;
  return size;
};

import { readUint32At } from "../binaryContainer.js";

export const VECTOR_WORD_BYTES = 4;
export const ARM_EXTERNAL_IRQ_BASE = 16;
export const armSlotMinimumBytes = (slot: number): number =>
  (slot + 1) * VECTOR_WORD_BYTES;
export const armIrq0Address = (vectorAddress: number): number =>
  vectorAddress + ARM_EXTERNAL_IRQ_BASE * VECTOR_WORD_BYTES;
export const ARM_M_PROFILE_VECTOR_PREFIX_BYTES = 2 * VECTOR_WORD_BYTES;

export const decodeArmMProfileVectorWords = (
  bytes: Uint8Array,
  offset = 0,
): readonly [initialStackPointer: number, resetWord: number] => [
  readUint32At(bytes, offset, true),
  readUint32At(bytes, offset + VECTOR_WORD_BYTES, true),
];

export const armMProfileThumbCodeAddress = (word: number): number | null =>
  (word & 1) === 0 ? null : word - 1;

export const decodeArmMProfileHandler = (word: number) => {
  if (word === 0) return { status: "null_entry", word } as const;
  if (word === 0xffff_ffff) return { status: "erased_entry", word } as const;
  const address = armMProfileThumbCodeAddress(word);
  return address === null
    ? ({ status: "invalid_even_thumb_address", word } as const)
    : ({ status: "active", word, address } as const);
};

import { isSafeByteRange } from "../../kernel/isSafeByteRange.js";

export const rangeFits = (bytes: Buffer, offset: number, length: number) =>
  isSafeByteRange(offset, length) && offset <= bytes.length - length;

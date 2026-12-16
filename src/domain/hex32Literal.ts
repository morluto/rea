/**
 * A 32-bit field as the reports spell it. Unlike `hexLiteral`, a number is read as
 * unsigned, which is what a header field means even when the high bit is set.
 */
export const hex32Literal = (value: number): string =>
  `0x${(value >>> 0).toString(16)}`;

/** An unsigned 32-bit field as eight bare lowercase hex digits. */
export const hex32Digits = (value: number): string =>
  (value >>> 0).toString(16).padStart(8, "0");

const unsignedHex32 = (value: number): string => (value >>> 0).toString(16);

export const hex32Literal = (value: number): string =>
  `0x${unsignedHex32(value)}`;

/** An unsigned 32-bit field as eight bare lowercase hex digits. */
export const hex32Digits = (value: number): string =>
  unsignedHex32(value).padStart(8, "0");

/** A 16-bit field as a `0x`-prefixed four-digit lowercase hex spelling. */
export const hex16Literal = (value: number): string =>
  `0x${value.toString(16).padStart(4, "0")}`;

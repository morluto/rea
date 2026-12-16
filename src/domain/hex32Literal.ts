export const hex32Literal = (value: number): string =>
  `0x${(value >>> 0).toString(16)}`;

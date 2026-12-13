/** Format a binary word with at least eight lowercase hexadecimal digits. */
export const hexWord = (value: number): string =>
  `0x${value.toString(16).padStart(8, "0")}`;

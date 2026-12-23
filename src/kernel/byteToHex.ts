export const byteToHex = (byte: number): string =>
  byte.toString(16).padStart(2, "0");

export const hexBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byteToHex(byte)).join("");

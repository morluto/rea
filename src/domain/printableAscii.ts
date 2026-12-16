import { nulTerminatedBytes } from "./nulTerminatedBytes.js";
/** True for a byte in printable ASCII, 0x20 through 0x7e. */
export const isPrintableAsciiByte = (byte: number): boolean =>
  byte >= 0x20 && byte <= 0x7e;

/** True for printable ASCII or the horizontal tab; one string-run byte. */
export const isPrintableAsciiOrTab = (byte: number): boolean =>
  isPrintableAsciiByte(byte) || byte === 0x09;

/** Render a fixed-width field, replacing bytes outside printable ASCII. */
export const printableAscii = (
  bytes: Uint8Array,
  replacement = "?",
): string => {
  let text = "";
  for (const byte of bytes)
    text += isPrintableAsciiByte(byte)
      ? String.fromCharCode(byte)
      : replacement;
  return text;
};

/** Render printable ASCII up to, but excluding, the first NUL. */
export const nulTerminatedPrintableAscii = (bytes: Uint8Array): string =>
  printableAscii(nulTerminatedBytes(bytes));

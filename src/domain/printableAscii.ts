/** Render a fixed-width field, replacing bytes outside printable ASCII. */
export const printableAscii = (
  bytes: Uint8Array,
  replacement = "?",
): string => {
  let text = "";
  for (const byte of bytes)
    text +=
      byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : replacement;
  return text;
};

/** Render printable ASCII up to, but excluding, the first NUL. */
export const nulTerminatedPrintableAscii = (bytes: Uint8Array): string => {
  const end = bytes.indexOf(0);
  return printableAscii(end < 0 ? bytes : bytes.subarray(0, end));
};

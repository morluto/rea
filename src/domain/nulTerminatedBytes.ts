/** Bytes up to the first NUL, or all bytes when no NUL is present. */
export const nulTerminatedBytes = (bytes: Uint8Array): Uint8Array => {
  const end = bytes.indexOf(0);
  return end < 0 ? bytes : bytes.subarray(0, end);
};

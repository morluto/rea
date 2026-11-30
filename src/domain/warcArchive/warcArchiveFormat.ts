/**
 * WARC 1.0 permits a trailing comment after a decimal major.minor version.
 * A matching version identifies the format, not the validity of its records.
 */
export const WARC_VERSION_LINE = /^WARC\/[0-9]+\.[0-9]+(?:[ \t]|$)/;

export const hasWarcHeader = (prefix: Uint8Array): boolean => {
  const lf = prefix.indexOf(0x0a);
  const end = lf === -1 ? prefix.length : lf;
  const contentEnd = end > 0 && prefix[end - 1] === 0x0d ? end - 1 : end;
  return WARC_VERSION_LINE.test(
    Buffer.from(prefix.buffer, prefix.byteOffset, contentEnd).toString(
      "latin1",
    ),
  );
};

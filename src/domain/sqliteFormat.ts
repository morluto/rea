/** The 16-byte header string that begins every SQLite 3 database file. */
export const SQLITE_HEADER = "SQLite format 3\0";

/** Whether leading bytes begin a SQLite 3 database file. */
export const hasSqliteHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= SQLITE_HEADER.length &&
  Buffer.from(prefix.buffer, prefix.byteOffset, SQLITE_HEADER.length).toString(
    "latin1",
  ) === SQLITE_HEADER;

/**
 * Whether the readable header prefix already diverges from the SQLite header
 * string. A shorter-than-header file is still a foreign file when the bytes
 * it does have disagree with the header at some position; only a prefix that
 * stays consistent with the header (including an empty one) remains in the
 * damaged-database path.
 */
export const foreignHeaderPrefix = (prefix: Uint8Array): boolean => {
  if (prefix.length === 0) return false;
  for (let index = 0; index < prefix.length; index += 1)
    if (prefix[index] !== SQLITE_HEADER.charCodeAt(index)) return true;
  return prefix.length === SQLITE_HEADER.length && !hasSqliteHeader(prefix);
};

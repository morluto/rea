/** The 16-byte header string that begins every SQLite 3 database file. */
export const SQLITE_HEADER = "SQLite format 3\0";

/** Whether available bytes contradict the SQLite header, ignoring any bytes after it. */
export const foreignHeaderPrefix = (prefix: Uint8Array): boolean =>
  !SQLITE_HEADER.startsWith(
    Buffer.from(
      prefix.buffer,
      prefix.byteOffset,
      Math.min(prefix.byteLength, SQLITE_HEADER.length),
    ).toString("latin1"),
  );

/** Whether leading bytes begin a SQLite 3 database file. */
export const hasSqliteHeader = (prefix: Uint8Array): boolean =>
  prefix.byteLength >= SQLITE_HEADER.length && !foreignHeaderPrefix(prefix);

export const SQLITE_HEADER = "SQLite format 3\0";
export const SQLITE_DATABASE_HEADER_BYTES = 100;

export const foreignHeaderPrefix = (prefix: Uint8Array): boolean =>
  !SQLITE_HEADER.startsWith(
    Buffer.from(
      prefix.buffer,
      prefix.byteOffset,
      Math.min(prefix.byteLength, SQLITE_HEADER.length),
    ).toString("latin1"),
  );

export const hasSqliteHeader = (prefix: Uint8Array): boolean =>
  prefix.byteLength >= SQLITE_HEADER.length && !foreignHeaderPrefix(prefix);

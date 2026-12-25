import { SQLITE_DATABASE_OUTPUT_BYTES } from "../domain/sqlite/sqliteDatabase.js";

export const SQLITE_DATABASE_LIMITS = {
  concurrentInspections: 2,
  outputBytes: SQLITE_DATABASE_OUTPUT_BYTES,
  diagnosticBytes: 1024 * 1024,
  workerHeapMiB: 256,
} as const;

export const SQLITE_WORKER_HEAP_BYTES =
  SQLITE_DATABASE_LIMITS.workerHeapMiB * 1024 * 1024;
export const SQLITE_INSPECTION_REASONS = [
  "malformed",
  "unrecognized",
  "truncated",
  "selection",
  "column-selection",
  "row-offset",
  "column-evaluation",
  "row-evaluation",
  "column-limit",
  "unsupported",
  "unavailable",
  "output-limit",
  "sqlite-nomem",
] as const;
export type SqliteInspectionReason = (typeof SQLITE_INSPECTION_REASONS)[number];
export const SQLITE_STRUCTURED_INSPECTION_REASONS = [
  "column-evaluation",
  "column-limit",
  "truncated",
] as const;
export class SqliteInspectionFailure extends Error {
  constructor(
    readonly reason: SqliteInspectionReason,
    message: string,
  ) {
    super(message);
  }
}
export class SqliteNotADatabaseFailure extends SqliteInspectionFailure {
  constructor() {
    super("malformed", "file is not a database");
  }
}
export class SqliteColumnEvaluationFailure extends SqliteInspectionFailure {
  constructor(
    message: string,
    readonly readableColumns: readonly string[],
  ) {
    super("column-evaluation", message);
  }
}
export class SqliteColumnLimitFailure extends SqliteInspectionFailure {
  constructor(
    message: string,
    readonly selectedColumns: number,
    readonly engineColumnLimit: number,
  ) {
    super("column-limit", message);
  }
}
export const SQLITE_ERROR = 1;
export const SQLITE_NOMEM = 7;
export const SQLITE_CORRUPT = 11;
export const SQLITE_TOOBIG = 18;
export const SQLITE_NOTADB = 26;

export const sqlitePrimaryResultCode = (cause: unknown): number | undefined =>
  cause instanceof Error &&
  "errcode" in cause &&
  typeof cause.errcode === "number"
    ? cause.errcode & 0xff
    : undefined;

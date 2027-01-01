import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { SQLITE_NATIVE_LIMITS_AVAILABLE } from "../../../fixtures/sqlite/database.js";
import { writeDatabaseFixture } from "../../../fixtures/sqlite/writeDatabase.js";
import { targetFailureReaders, type TargetFailureCase } from "../registry.js";

const sqlitePrefix = (length: number) => async (root: string) => {
  const path = join(root, "complete.db");
  writeDatabaseFixture(path, "CREATE TABLE example (value TEXT)");
  return (await readFile(path)).subarray(0, length);
};

const truncatedHeader = (length: number): TargetFailureCase => ({
  name: `sqlite-header-cut-at-${length}`,
  kind: "truncated",
  bytes: sqlitePrefix(length),
  facts: {
    format: "sqlite",
    reason:
      "SQLite database header is truncated: the file has fewer than 100 bytes",
    field: "header",
    offset: 0,
    available_bytes: length,
    required_bytes: 100,
  },
  identity: false,
});

const foreign = (name: string, data: string): TargetFailureCase => ({
  name,
  kind: "unrecognized",
  bytes: () => Buffer.from(data, "latin1"),
  facts: { format: "sqlite", reason: "file is not a database" },
  identity: false,
});

export default targetFailureReaders([
  {
    operation: "inspect_sqlite_database",
    available: SQLITE_NATIVE_LIMITS_AVAILABLE,
    cases: [
      ...[1, 4, 16, 99].map(truncatedHeader),
      {
        name: "complete-header-only",
        kind: "malformed",
        bytes: sqlitePrefix(100),
        facts: { format: "sqlite", reason: "database disk image is malformed" },
        identity: false,
      },
      foreign("foreign-byte", "M"),
      foreign("foreign-prefix", "MZ\x90\x00\xff"),
      foreign("wrong-last-signature-byte", "SQLite format 3!"),
      foreign("not-a-database", "selected non-SQLite bytes"),
    ],
  },
]);

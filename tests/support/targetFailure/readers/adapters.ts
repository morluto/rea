import { targetFailureReaders } from "../registry.js";

export default targetFailureReaders([
  {
    operation: "inspect_sqlite_database",
    cases: [
      {
        name: "sqlite-header-cut-after-signature",
        kind: "truncated",
        bytes: () => Buffer.from("SQLite format 3\0", "latin1"),
        facts: { format: "sqlite" },
        identity: false,
      },
      {
        name: "not-a-database",
        kind: "unrecognized",
        bytes: () => Buffer.from("selected non-SQLite bytes"),
        facts: { format: "sqlite" },
        identity: false,
      },
    ],
  },
]);

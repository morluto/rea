import { targetFailureReaders } from "../registry.js";

export default targetFailureReaders([
  {
    operation: "inspect_sqlite_database",
    cases: [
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

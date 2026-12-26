import { fileURLToPath } from "node:url";

import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import type { SqliteWorkerLauncher } from "../../../src/sqlite/SqliteDatabaseWorkerExecution.js";

const sourcePath = fileURLToPath(
  new URL("../../../src/sqlite/SqliteDatabaseWorker.js", import.meta.url),
);
export const sqliteWorkerUrl = new URL(
  "../../../dist/sqlite/SqliteDatabaseWorker.js",
  import.meta.url,
);

export const launchSqliteWorker: NonNullable<SqliteWorkerLauncher> = (spawn) =>
  spawnOwnedProviderProcess({
    ...spawn,
    arguments: spawn.arguments.map((argument) =>
      argument === sourcePath ? fileURLToPath(sqliteWorkerUrl) : argument,
    ),
  });

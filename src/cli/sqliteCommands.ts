import type { Logger } from "pino";

import { createSqliteDatabaseService } from "../composition/sqlite.js";
import { SQLITE_TOOL_CONTRACTS } from "../contracts/sqlite/sqliteToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import type { CliInstance } from "./types.js";

export const registerSqliteCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  const service = createSqliteDatabaseService(environment);
  const contract = contractNamed(
    SQLITE_TOOL_CONTRACTS,
    "inspect_sqlite_database",
  );
  registerContractCommand(
    cli,
    logger,
    contract,
    {
      description:
        "Inspect SQLite schema and optional ordinary-table rows from a local snapshot",
      positionals: ["path"],
      callerPaths: ["path"],
      crossFieldRules: "argv",
      evidenceDelivery: true,
      jsonText: ["producer_limits"],
      fields: {
        path: { description: "Local SQLite database snapshot" },
        producer_limits: { description: PRODUCER_LIMITS_HELP },
        table: { description: "Exact ordinary table name to read" },
        columns: {
          name: "column",
          description:
            "Repeat to select exact row columns in the requested order; requires table",
        },
        schema_scope: {
          description:
            "Compact inventory by default, or selected-table details when table is supplied; database requests full schema",
        },
        include_index_terms: {
          description:
            "Include ordered index terms from pragma_index_xinfo for indexes in the requested schema scope",
        },
        row_limit: {
          description:
            "Positive safe integer row count; default 20; requires table",
        },
        row_offset: {
          description:
            "Non-negative safe integer rows to skip before the window; default 0; requires table",
        },
      },
    },
    deliverWithService(() => service, "sqlite"),
  );
};

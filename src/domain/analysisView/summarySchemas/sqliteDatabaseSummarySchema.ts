import { producerSummarySchema } from "../analysisViewBase.js";
import { sqliteDatabaseSummarySchema } from "../sqliteDatabaseView.js";

export const sqliteDatabaseSummaryViewResultSchema = producerSummarySchema(
  "inspect_sqlite_database",
  sqliteDatabaseSummarySchema,
);

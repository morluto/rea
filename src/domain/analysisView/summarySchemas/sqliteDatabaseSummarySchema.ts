import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { sqliteDatabaseSummarySchema } from "../sqliteDatabaseView.js";

export const sqliteDatabaseSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_sqlite_database"),
  summary: sqliteDatabaseSummarySchema,
});

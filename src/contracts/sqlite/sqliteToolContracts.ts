import {
  inspectSqliteDatabaseInputSchema,
  sqliteDatabaseSchema,
} from "../../domain/sqlite/sqliteDatabase.js";
import { sqliteDatabaseSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/sqliteDatabaseSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";

export const SQLITE_TOOL_CONTRACTS = [
  {
    name: "inspect_sqlite_database",
    cli: true,
    ...toolContractMetadata(
      "inspect_sqlite_database",
      toolEffects({
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
      }),
    ),
    kind: "artifact-provider",
    description:
      "Inspect a quiescent SQLite snapshot and sibling WAL read-only with DatabaseSync.limits (unavailable on Node.js 22.x). Returns SHA-256 and schema. Use schema_scope database for expanded schema or exact table/columns for rows (default 20). row_offset pages by rowid or primary key while digests match. Supports declared aliases for shadowed rowid, 64-bit integers, text bytes and blobs with explicit truncation. No live atomicity, custom SQL, views, virtual tables, extensions, repair or encryption. Two inspections per provider. Retry when busy. worker_timeout_ms covers worker startup, query and reply only. Separate snapshot and worker limits do not bound total heap. Summary covers database/WAL identity, schema counts and the row window. Page with kind evidence-json.",
    inputSchema: inspectSqliteDatabaseInputSchema
      .safeExtend({ detail: analysisDetailSchema })
      .meta(inspectSqliteDatabaseInputSchema.meta() ?? {}),
    outputSchema: analysisDetailOutputSchemaOf(
      sqliteDatabaseSchema,
      sqliteDatabaseSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect a compact inventory of a local SQLite snapshot",
        input: { path: "/artifacts/application.sqlite" },
      },
      {
        title: "Read selected rows from an ordinary table",
        input: {
          path: "/artifacts/application.sqlite",
          table: "settings",
          columns: ["key", "value"],
          row_limit: 20,
        },
      },
      {
        title: "Read a later page of selected rows in a stated order",
        input: {
          path: "/artifacts/application.sqlite",
          table: "settings",
          row_offset: 20,
          row_limit: 20,
        },
      },
      {
        title: "Expand the complete stored schema",
        input: {
          path: "/artifacts/application.sqlite",
          schema_scope: "database",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];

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

/** Snapshot inspection is independent of any active native-analysis target. */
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
      "Inspect a local SQLite snapshot and sibling WAL without modifying them. Returns their SHA-256 and schema inventory; select an exact ordinary table and columns for rows (default 20), or schema_scope database for expanded schema. row_offset pages a stated rowid/primary-key order while database/WAL digests match. A declared rowid alias can supply the order if all built-in aliases are shadowed. Values preserve 64-bit integers, text bytes and blobs with explicit truncation. Needs DatabaseSync.limits, so unavailable on Node.js 22.x. worker_timeout_ms bounds worker startup/query/reply work, not snapshot acquisition, cleanup or host delivery; independent safety budgets remain. Supply a quiescent snapshot; no atomic live-snapshot claim. No arbitrary SQL, WHERE/ORDER BY, views/virtual tables, extensions, repair or encryption. Two inspections may run per provider; occupied capacity is retryable. Temporary-copy/worker bounds do not cap overall native heap. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of database/WAL identity, schema counts and the row window; inspect_analysis_view kind evidence-json pages the complete record.",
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

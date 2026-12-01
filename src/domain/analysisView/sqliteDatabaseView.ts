import { z } from "zod";
import { ok } from "../result.js";
import { sqliteDatabaseSchema } from "../sqlite/sqliteDatabase.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const count = z.int().nonnegative();

export const sqliteDatabaseSummarySchema = sqliteDatabaseSchema
  .pick({ artifact: true, wal: true, database_encoding: true })
  .extend({
    schema_scope: sqliteDatabaseSchema.shape.schema.shape.scope,
    table_count: count,
    index_count: count,
    view_count: count,
    trigger_count: count,
    rows: z
      .strictObject({
        column_count: count,
        returned_rows: count,
        row_offset: count,
        next_row_offset: count.nullable(),
        truncated: z.boolean(),
        order: z.enum(["rowid", "primary_key", "unspecified"]),
      })
      .nullable(),
  });

const readReport = createAnalysisViewResultReader(sqliteDatabaseSchema);

export const projectSqliteDatabaseView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "SQLite database Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const { artifact, wal, database_encoding, schema, rows, limitations } =
    parsed.value;
  return ok({
    ...viewParentIdentity(parent, "inspect_sqlite_database"),
    artifact: { path: artifact.path, sha256: artifact.sha256 },
    limitations: boundedViewLimitations(parent, limitations),
    unknowns: [],
    kind: "summary" as const,
    view,
    summary: {
      artifact,
      wal,
      database_encoding,
      schema_scope: schema.scope,
      table_count: schema.tables.length,
      index_count: schema.indexes.length,
      view_count: schema.views.length,
      trigger_count: schema.triggers.length,
      rows:
        rows === null
          ? null
          : {
              column_count: rows.columns.length,
              returned_rows: rows.returned_rows,
              row_offset: rows.row_offset,
              next_row_offset: rows.next_row_offset,
              truncated: rows.truncated,
              order: rows.order,
            },
    },
    coverage: completeWithinViewCoverage(
      rows?.returned_rows ?? schema.tables.length,
    ),
  });
};

import { z } from "zod";
import { sqliteDatabaseSchema } from "../sqlite/sqliteDatabase.js";
import { artifactSummaryView } from "./analysisViewBase.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

const count = z.int().nonnegative();
const rowsShape = sqliteDatabaseSchema.shape.rows.unwrap().shape;

/** Snapshot identity, schema counts and the selected row window; cells stay in the complete parent. */
export const sqliteDatabaseSummarySchema = sqliteDatabaseSchema
  .pick({
    artifact: true,
    wal: true,
    engine: true,
    database_encoding: true,
  })
  .extend({
    schema_scope: sqliteDatabaseSchema.shape.schema.shape.scope,
    table_count: count,
    index_count: count,
    view_count: count,
    trigger_count: count,
    rows: z
      .strictObject({
        table: rowsShape.table,
        column_count: count,
        row_limit: rowsShape.row_limit,
        returned_rows: rowsShape.returned_rows,
        truncated: rowsShape.truncated,
        order: rowsShape.order,
        row_offset: rowsShape.row_offset,
        next_row_offset: rowsShape.next_row_offset,
      })
      .nullable(),
    limitation_count: count,
  });

/** Summarize a retained SQLite inspection without reopening the snapshot. */
export const projectSqliteDatabaseView = createSummaryReportProjector(
  sqliteDatabaseSchema,
  "SQLite database Evidence supports the summary view.",
  (parent, view, report) => {
    const { rows, schema } = report;
    const summary = {
      artifact: report.artifact,
      wal: report.wal,
      engine: report.engine,
      database_encoding: report.database_encoding,
      schema_scope: schema.scope,
      table_count: schema.tables.length,
      index_count: schema.indexes.length,
      view_count: schema.views.length,
      trigger_count: schema.triggers.length,
      rows:
        rows === null
          ? null
          : {
              table: rows.table,
              column_count: rows.columns.length,
              row_limit: rows.row_limit,
              returned_rows: rows.returned_rows,
              truncated: rows.truncated,
              order: rows.order,
              row_offset: rows.row_offset,
              next_row_offset: rows.next_row_offset,
            },
      limitation_count: report.limitations.length,
    };
    return artifactSummaryView(parent, view, {
      operation: "inspect_sqlite_database",
      summary,
      examined: rows === null ? schema.tables.length : rows.returned_rows,
      reportLimitations: report.limitations,
    });
  },
);

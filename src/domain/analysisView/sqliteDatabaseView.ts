import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import {
  sqliteDatabaseSchema,
  sqliteRowWindowIssue,
} from "../sqlite/sqliteDatabase.js";
import { artifactSummaryView } from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

const count = z.int().nonnegative();
const { schema: catalog, rows, limitations } = sqliteDatabaseSchema.shape;
const rowWindow = rows.unwrap();
const rowsShape = rowWindow.shape;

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

type Summary = z.output<typeof sqliteDatabaseSummarySchema>;
type Path = readonly PropertyKey[];
type CheckEntry = (entry: unknown, path: Path) => void | Generator<void, void>;

const ENTRIES_PER_CHECKPOINT = 64;

const summaryValidation = () => {
  const issues: z.core.$ZodIssue[] = [];
  let entries = 0;
  const check = <Value>(
    schema: z.ZodType<Value>,
    value: unknown,
    path: Path,
  ) => {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues)
      issues.push({ ...issue, path: [...path, ...issue.path] });
    return undefined;
  };
  function* scan(
    schema: z.ZodArray<z.ZodType>,
    value: unknown,
    path: Path,
    checkEntry?: CheckEntry,
  ): Generator<void, number> {
    if (!Array.isArray(value)) {
      check(schema, value, path);
      return 0;
    }
    const values: readonly unknown[] = value;
    for (const [index, entry] of values.entries()) {
      if (entries > 0 && entries % ENTRIES_PER_CHECKPOINT === 0) yield;
      entries++;
      const entryPath = [...path, index];
      if (checkEntry === undefined) check(schema.element, entry, entryPath);
      else {
        const steps = checkEntry(entry, entryPath);
        if (steps !== undefined) yield* steps;
      }
    }
    return values.length;
  }
  return { issues, check, scan };
};

type SummaryValidation = ReturnType<typeof summaryValidation>;

const unparsed = z.unknown().optional();
const header = sqliteDatabaseSchema.extend({
  schema: unparsed,
  rows: unparsed,
  limitations: unparsed,
});
const { tables, indexes, views, triggers } = catalog.shape;
const catalogHeader = catalog.extend({
  tables: unparsed,
  indexes: unparsed,
  views: unparsed,
  triggers: unparsed,
});
const tableHeader = tables.element.extend({ columns: unparsed });
const indexHeader = indexes.element.extend({ terms: unparsed });
const rowHeader = rowWindow.extend({
  columns: unparsed,
  values: unparsed,
});

function* readRowSummary(
  input: unknown,
  { issues, check, scan }: SummaryValidation,
): Generator<void, Summary["rows"]> {
  if (input === null) return null;
  const priorIssues = issues.length;
  const metadata = check(rowHeader, input, ["rows"]);
  if (!isRecord(input)) return null;
  const column_count = yield* scan(rowsShape.columns, input.columns, [
    "rows",
    "columns",
  ]);
  let rectangular = true;
  const rowCount = yield* scan(
    rowsShape.values,
    input.values,
    ["rows", "values"],
    function* (row, path) {
      const width = yield* scan(rowsShape.values.element, row, path);
      rectangular = rectangular && width === column_count;
    },
  );
  if (metadata === undefined || issues.length !== priorIssues) return null;
  const issue = sqliteRowWindowIssue(metadata, rowCount, rectangular);
  if (issue !== undefined) issues.push({ ...issue, path: ["rows"] });
  const { columns: _columns, values: _values, ...window } = metadata;
  return { ...window, column_count };
}

function* readCatalogSummary(
  input: unknown,
  { check, scan }: SummaryValidation,
) {
  const metadata = check(catalogHeader, input, ["schema"]);
  if (!isRecord(input)) return undefined;
  const table_count = yield* scan(
    tables,
    input.tables,
    ["schema", "tables"],
    function* (value, path) {
      check(tableHeader, value, path);
      if (isRecord(value))
        yield* scan(tables.element.shape.columns, value.columns, [
          ...path,
          "columns",
        ]);
    },
  );
  const index_count = yield* scan(
    indexes,
    input.indexes,
    ["schema", "indexes"],
    function* (value, path) {
      check(indexHeader, value, path);
      if (isRecord(value) && value.terms !== undefined)
        yield* scan(indexes.element.shape.terms.unwrap(), value.terms, [
          ...path,
          "terms",
        ]);
    },
  );
  const view_count = yield* scan(views, input.views, ["schema", "views"]);
  const trigger_count = yield* scan(triggers, input.triggers, [
    "schema",
    "triggers",
  ]);
  if (metadata === undefined) return undefined;
  return {
    schema_scope: metadata.scope,
    table_count,
    index_count,
    view_count,
    trigger_count,
  };
}

const readSqliteSummary = createReportStepsReader<{
  summary: Summary;
  limitations: string[];
}>(function* (input) {
  const validation = summaryValidation();
  const { issues, check, scan } = validation;
  const report = check(header, input, []);
  if (!isRecord(input))
    return { success: false, error: new z.ZodError(issues) };
  const catalogFacts = yield* readCatalogSummary(input.schema, validation);
  const rows = yield* readRowSummary(input.rows, validation);
  const messages: string[] = [];
  const limitation_count = yield* scan(
    limitations,
    input.limitations,
    ["limitations"],
    (value, path) => {
      const message = check(limitations.element, value, path);
      if (message !== undefined) messages.push(message);
    },
  );
  if (report === undefined || catalogFacts === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, wal, engine, database_encoding } = report;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        wal,
        engine,
        database_encoding,
        ...catalogFacts,
        rows,
        limitation_count,
      },
      limitations: messages,
    },
  };
});

function* projectSqliteDatabaseViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "SQLite database Evidence supports the summary view.",
    );
  const result = yield* readSqliteSummary(parent);
  if (!result.ok) return result;
  const { summary, limitations } = result.value;
  return artifactSummaryView(parent, view, {
    operation: "inspect_sqlite_database",
    summary,
    examined: summary.rows?.returned_rows ?? summary.table_count,
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
  });
}

export const projectSqliteDatabaseView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectSqliteDatabaseViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectSqliteDatabaseViewSteps },
);

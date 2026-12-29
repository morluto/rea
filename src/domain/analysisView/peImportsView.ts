import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { byteBoundedList } from "../boundedList.js";
import { peImportsSchema } from "../native/peImports.js";
import { ok } from "../result.js";
import { checkRowsSteps, checkValueAtPath } from "../zodCollectionSteps.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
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
import { viewParentIdentity } from "./viewParentIdentity.js";

const DLL_LIST_BYTES = 16 * 1024;

const count = z.int().nonnegative();

const dllRowSchema = z.strictObject({
  name: peImportsSchema.shape.imports.element.shape.name,
  delay_load: z.boolean(),
  function_count: count,
});

export const peImportsSummarySchema = peImportsSchema
  .pick({
    artifact: true,
    format: true,
    machine: true,
    bits: true,
    architecture: true,
    imphash: true,
    coverage: true,
  })
  .extend({
    dlls: z
      .strictObject({ items: z.array(dllRowSchema), omitted: count })
      .describe(
        `Standard then delay-load DLLs in table order, within ${String(DLL_LIST_BYTES)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
      ),
    issue_count: count,
    limitation_count: count,
  });

const fields = peImportsSchema.shape;
const reportHeader = peImportsSchema.extend({
  import_directory: z.unknown(),
  delay_import_directory: z.unknown(),
  imports: z.unknown(),
  delay_imports: z.unknown(),
  issues: z.unknown(),
  header_anomalies: z.unknown(),
  limitations: z.unknown(),
});
const directory = fields.import_directory.unwrap();
const directoryHeader = directory.extend({ locations: z.unknown() });
const dllHeaders = {
  imports: fields.imports.element.extend({ functions: z.unknown() }),
  delay_imports: fields.delay_imports.element.extend({
    functions: z.unknown(),
  }),
};

type Summary = z.output<typeof peImportsSummarySchema>;

const readPeImportSummary = createReportStepsReader<{
  summary: Summary;
  examined: number;
  limitations: string[];
}>(function* (source) {
  const header = reportHeader.safeParse(source);
  if (!isRecord(source))
    return { success: false, error: header.error ?? new z.ZodError([]) };
  const issues = header.success ? [] : [...header.error.issues];
  for (const key of ["import_directory", "delay_import_directory"] as const) {
    const value = source[key];
    if (value === null) continue;
    const parsed = checkValueAtPath(directoryHeader, value, [key], issues);
    if (parsed !== undefined)
      yield* checkRowsSteps(
        directory.shape.locations,
        parsed.locations,
        [key, "locations"],
        issues,
      );
  }
  const rows: z.output<typeof dllRowSchema>[] = [];
  for (const table of ["imports", "delay_imports"] as const)
    yield* checkRowsSteps(
      fields[table],
      source[table],
      [table],
      issues,
      function* (value, path) {
        const entry = checkValueAtPath<{
          name: string | null;
          functions: unknown;
        }>(dllHeaders[table], value, path, issues);
        if (entry === undefined) return;
        const function_count = yield* checkRowsSteps(
          fields[table].element.shape.functions,
          entry.functions,
          [...path, "functions"],
          issues,
        );
        rows.push({
          name: entry.name,
          delay_load: table === "delay_imports",
          function_count,
        });
      },
    );
  const issue_count = yield* checkRowsSteps(
    fields.issues,
    source.issues,
    ["issues"],
    issues,
  );
  if (source.header_anomalies !== undefined)
    yield* checkRowsSteps(
      fields.header_anomalies.unwrap(),
      source.header_anomalies,
      ["header_anomalies"],
      issues,
    );
  const limitations: string[] = [];
  const limitation_count = yield* checkRowsSteps(
    fields.limitations,
    source.limitations,
    ["limitations"],
    issues,
    (value, path) => {
      const message = checkValueAtPath(
        fields.limitations.element,
        value,
        path,
        issues,
      );
      if (message !== undefined) limitations.push(message);
    },
  );
  if (!header.success || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, format, machine, bits, architecture, imphash, coverage } =
    header.data;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        format,
        machine,
        bits,
        architecture,
        imphash,
        coverage,
        dlls: byteBoundedList(rows, DLL_LIST_BYTES),
        issue_count,
        limitation_count,
      },
      examined: rows.length,
      limitations,
    },
  };
});

export function* projectPeImportsViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView("PE import Evidence supports the summary view.");
  const parsed = yield* readPeImportSummary(parent);
  if (!parsed.ok) return parsed;
  const { summary, examined, limitations } = parsed.value;
  const reason = summary.coverage.reason;
  return ok({
    ...viewParentIdentity(parent, "inspect_pe_imports"),
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
    unknowns:
      reason === null
        ? []
        : [
            `${reason}; a DLL or function missing from these rows is not proof the image does not import it.`,
          ],
    ...artifactSummaryViewFields(view, summary, examined),
  });
}

export const projectPeImportsView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectPeImportsViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

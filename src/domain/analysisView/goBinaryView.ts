import { fallbackEnvelopeTooLarge } from "./analysisViewPageBudget.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { completeOrUnknownCoverageSchema } from "../coverage.js";
import {
  goBinarySchema,
  goBuildInfoSchema,
  goModuleMetadataSchema,
  goModuleSchema,
  goStringLiteralSchema,
  goStringLiteralsSchema,
  type GoBinary,
  type GoStringBudgetKey,
} from "../go/goBinary.js";
import { goFunctionEntrySchema } from "../go/goFunctionTable.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { createMetadataReportReader } from "./metadataReportSubject.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import {
  artifactReportContext,
  boundedViewMessages,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { filterSet, matchingViewFields, pickFields } from "./selectViewRows.js";

const indexSchema = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const settingSchema = goModuleMetadataSchema.shape.settings.element;
const dependencyFields = goModuleSchema.keyof();
const settingFields = settingSchema.keyof();
const literalFields = goStringLiteralSchema.keyof();
const functionFields = goFunctionEntrySchema.keyof();
const functionCoverage = {
  complete: "complete",
  unavailable: "unknown",
} as const;
const page = {
  kind: z.literal("go"),
  indices: z.array(indexSchema).optional(),
  offset: indexSchema.default(0),
  limit: z.number().int().positive().default(64),
};

export const goBinaryViewRequestSchema = z.discriminatedUnion("collection", [
  z.strictObject({
    ...page,
    collection: z.literal("dependencies"),
    paths: z.array(z.string()).optional(),
    fields: z.array(dependencyFields).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("settings"),
    keys: z.array(z.string()).optional(),
    fields: z.array(settingFields).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("string_literals"),
    values: z.array(z.string()).optional(),
    contains: z.string().min(1).optional(),
    fields: z.array(literalFields).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("functions"),
    names: z.array(z.string()).optional(),
    fields: z.array(functionFields).optional(),
  }),
]);

export const goBinaryViewPageSchema = z.discriminatedUnion("collection", [
  z.strictObject({
    collection: z.literal("dependencies"),
    rows: z.array(goModuleSchema.partial().extend({ index: indexSchema })),
  }),
  z.strictObject({
    collection: z.literal("settings"),
    rows: z.array(settingSchema.partial().extend({ index: indexSchema })),
  }),
  z.strictObject({
    collection: z.literal("string_literals"),
    rows: z.array(
      goStringLiteralSchema.partial().extend({ index: indexSchema }),
    ),
  }),
  z.strictObject({
    collection: z.literal("functions"),
    rows: z.array(
      goFunctionEntrySchema.partial().extend({ index: indexSchema }),
    ),
  }),
]);

export const goBinaryViewContextSchema = z.strictObject({
  source_coverage: z.strictObject({
    build_info_available: z.boolean(),
    module_parse_complete: z.boolean().nullable(),
    runtime_dependencies: z.literal("unknown"),
    functions: completeOrUnknownCoverageSchema.exactOptional(),
    // domain-vocabulary: whether the optional static (ptr, len) scan was not requested, finished within its budgets, or stopped at a budget.
    string_literals: z.enum(["not-requested", "complete", "truncated"]),
  }),
});

export const goBinarySummarySchema = z.strictObject({
  bytes: count,
  format: goBinarySchema.shape.format,
  architecture: goBinarySchema.shape.architecture,
  bits: goBinarySchema.shape.bits,
  byte_order: goBinarySchema.shape.byte_order,
  selected_slice: goBinarySchema.shape.selected_slice,
  build_info: goBuildInfoSchema
    .omit({
      go_version_bytes_base64: true,
      module_text: true,
      module_bytes_base64: true,
      module: true,
    })
    .extend({
      module: goModuleMetadataSchema
        .omit({
          dependencies: true,
          settings: true,
          unparsed_lines: true,
          unparsed_line_bytes_base64: true,
        })
        .extend({
          available_counts: z.strictObject({
            dependencies: count,
            settings: count,
            unparsed_lines: count,
            unparsed_line_bytes_base64: count,
          }),
        }),
    })
    .nullable(),
  string_literals: goStringLiteralsSchema
    .omit({ items: true })
    .extend({ available_count: count })
    .exactOptional(),
  functions: z
    .strictObject({ available_count: count.nullable() })
    .exactOptional(),
});

export const readGoMetadataReport = createMetadataReportReader(
  goBinarySchema,
  "Go parent subject must identify the report's exact artifact.",
);

const GO_BINARY_RUNTIME_UNKNOWN =
  "Embedded build records do not establish complete runtime dependencies or target behavior.";

export const goBinaryUnknowns = (
  report: GoBinary,
): {
  readonly values: readonly string[];
  readonly required: readonly string[];
} => {
  const info = report.build_info;
  const stringLiterals = report.string_literals;
  const required = [GO_BINARY_RUNTIME_UNKNOWN];
  const values = [...required];
  if (info === null) {
    values.push(
      "Build information is unavailable; language and dependencies remain unknown.",
    );
  } else {
    if (!info.module.complete)
      values.push(
        "Some module records were not parsed; consult the complete parent Evidence for original lines and bytes.",
      );
    if (info.module.main === null)
      values.push(
        "No main module was decoded; embedded dependency coverage remains unknown.",
      );
  }
  if (stringLiterals !== undefined) {
    values.push(
      "Recovered string_literals reflect static (ptr, len) pairs into read-only data; stack/immediate strings and runtime reachability remain unknown.",
    );
    if (stringLiterals.truncated) {
      const limits = stringLiterals.limits_reached ?? [];
      const isOutputLimit = (limit: GoStringBudgetKey): boolean =>
        limit === "max_string_literals" || limit === "max_string_bytes";
      if (limits.some(isOutputLimit))
        values.push(
          "The output limit omitted some discovered Go string literals.",
        );
      if (limits.some((limit) => !isOutputLimit(limit)))
        values.push(
          "Go string-literal discovery is incomplete because a collection limit was reached.",
        );
      if (limits.length === 0)
        values.push(
          "Go string literals were truncated. The retained Evidence does not record which limits were reached.",
        );
    }
  }
  return { required, values };
};

export const projectGoBinaryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof goBinaryViewRequestSchema>
  >(admitted, "summary", "go");
  if (view === undefined)
    return invalidAnalysisView(
      "Go build Evidence supports summary, go and cyclonedx views.",
    );
  const parsed = readGoMetadataReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const info = report.build_info;
  const unknowns = goBinaryUnknowns(report);
  const stringLiterals = report.string_literals;
  const functions = report.functions;
  const shared = {
    ...artifactReportContext(parent, "inspect_go_binary", report),
    source_coverage: {
      build_info_available: info !== null,
      module_parse_complete: info?.module.complete ?? null,
      runtime_dependencies: "unknown" as const,
      ...(functions === undefined
        ? {}
        : { functions: functionCoverage[functions.state] }),
      string_literals:
        stringLiterals === undefined
          ? ("not-requested" as const)
          : stringLiterals.truncated
            ? ("truncated" as const)
            : ("complete" as const),
    },
    unknowns: boundedViewMessages(
      unknowns.values,
      parent.evidenceId,
      "unknowns",
      unknowns.required,
    ),
  };
  if (view.kind === "summary") {
    let stringSummary: z.output<
      typeof goBinarySummarySchema
    >["string_literals"];
    if (stringLiterals !== undefined) {
      const { items, ...facts } = stringLiterals;
      stringSummary = { ...facts, available_count: items.length };
    }
    return completeSummaryView(shared, view, {
      bytes: report.artifact.bytes,
      format: report.format,
      architecture: report.architecture,
      bits: report.bits,
      byte_order: report.byte_order,
      ...(report.selected_slice === undefined
        ? {}
        : { selected_slice: report.selected_slice }),
      build_info:
        info === null
          ? null
          : {
              header_offset: info.header_offset,
              encoding: info.encoding,
              go_version: info.go_version,
              version_location: info.version_location,
              module_location: info.module_location,
              module: {
                path: info.module.path,
                main: info.module.main,
                complete: info.module.complete,
                available_counts: {
                  dependencies: info.module.dependencies.length,
                  settings: info.module.settings.length,
                  unparsed_lines: info.module.unparsed_lines.length,
                  unparsed_line_bytes_base64:
                    info.module.unparsed_line_bytes_base64.length,
                },
              },
            },
      ...(stringSummary === undefined
        ? {}
        : {
            string_literals: stringSummary,
          }),
      ...(functions === undefined
        ? {}
        : {
            functions: {
              available_count:
                functions.state === "complete"
                  ? functions.entries.length
                  : null,
            },
          }),
    });
  }
  const projectPage = <
    Request extends z.output<typeof goBinaryViewRequestSchema>,
    Source extends Record<string, unknown>,
  >(
    request: Request,
    rows: readonly Source[] | null,
    matches: ((row: Source, index: number) => boolean) | undefined,
    fieldKeys: readonly (keyof Source & string)[],
  ) => {
    const fields = filterSet<string>(rows === null ? undefined : view.fields);
    const selectedFields =
      fields === undefined
        ? fieldKeys
        : fieldKeys.filter((key) => fields.has(key));
    const collection: Request["collection"] = request.collection;
    type PageRow = Partial<Source> & { index: number };
    const envelope = (rows: PageRow[]) => ({
      kind: "go" as const,
      view: request,
      ...shared,
      page: { collection, rows },
    });
    const pageEnvelope = envelope([]);
    const { items, coverage } =
      rows === null
        ? { items: [], coverage: unavailableViewCoverage() }
        : selectViewPageWithSingleRowFallback(
            rows,
            request,
            {
              matches,
              project: (row, index) => ({
                index,
                ...pickFields(row, selectedFields),
              }),
              candidateIndices: filterSet(request.indices),
            },
            pageEnvelope,
            `Go ${collection}`,
          );
    if (fallbackEnvelopeTooLarge(items.length, pageEnvelope, coverage))
      return analysisViewPageTooLarge(
        parent.evidenceId,
        "The Go view exceeds the page byte allowance before adding any rows.",
        { collection },
      );
    return ok({ ...envelope(items as unknown as PageRow[]), coverage });
  };
  if (view.collection === "functions") {
    if (functions === undefined)
      return invalidAnalysisView(
        "Parent Go Evidence did not collect functions. Re-run inspect_go_binary with functions: true.",
        "collection",
      );
    return projectPage(
      view,
      functions.state === "complete" ? functions.entries : null,
      matchingViewFields([["name", view.names]]),
      functionFields.options,
    );
  }
  if (view.collection === "string_literals") {
    if (stringLiterals === undefined)
      return invalidAnalysisView(
        "Parent Go Evidence did not collect string_literals; re-run inspect_go_binary with include_string_literals: true.",
        "collection",
      );
    const values = filterSet(view.values);
    const needle = view.contains;
    const matchLiteral =
      values === undefined && needle === undefined
        ? undefined
        : (row: (typeof stringLiterals.items)[number]) =>
            (values?.has(row.value) ?? true) &&
            (needle === undefined || row.value.includes(needle));
    return projectPage(
      view,
      stringLiterals.items,
      matchLiteral,
      literalFields.options,
    );
  }
  if (info === null) return projectPage(view, null, undefined, []);
  if (view.collection === "dependencies")
    return projectPage(
      view,
      info.module.dependencies,
      matchingViewFields([["path", view.paths]]),
      dependencyFields.options,
    );
  return projectPage(
    view,
    info.module.settings,
    matchingViewFields([["key", view.keys]]),
    settingFields.options,
  );
};

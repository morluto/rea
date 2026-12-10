import { completeSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { erlangBeamSchema, type ErlangBeam } from "../erlang/beam.js";
import type { JsonValue } from "../jsonValue.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  completeDelivery,
  summaryDelivery,
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  artifactReportContext,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import { filterSet, pickSourceOrderedFields } from "./selectViewRows.js";
import {
  PLACEHOLDER_COVERAGE,
  selectViewPageWithSingleRowFallback,
} from "./byteBoundedViewRows.js";

const atom = erlangBeamSchema.shape.atoms.unwrap().element;
const functionEntry = erlangBeamSchema.shape.exports.unwrap().element;
const imported = erlangBeamSchema.shape.imports.unwrap().element;
const lambda = erlangBeamSchema.shape.lambdas.unwrap().element;
const chunk = erlangBeamSchema.shape.chunks.element;
const page = {
  kind: z.literal("beam"),
  names: z.array(z.string()).optional(),
  indices: z.array(z.int().nonnegative()).optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
};

const collectionRequest = <Collection extends Table, Fields extends z.ZodType>(
  collection: Collection,
  fields: Fields,
) =>
  z.strictObject({
    ...page,
    collection: z.literal(collection),
    fields: z.array(fields).optional(),
  });

/** Names select exact retained names; function names retain every arity and row. */
export const erlangBeamViewRequestSchema = z.discriminatedUnion("collection", [
  collectionRequest("atoms", atom.keyof()),
  collectionRequest("exports", functionEntry.keyof()),
  collectionRequest("locals", functionEntry.keyof()),
  z.strictObject({
    ...page,
    collection: z.literal("imports"),
    modules: z.array(z.string()).optional(),
    fields: z.array(imported.keyof()).optional(),
  }),
  collectionRequest("lambdas", lambda.keyof()),
  collectionRequest("chunks", chunk.keyof()),
]);
const index = { source_index: z.int().nonnegative() };
const collectionPage = <Collection extends Table, Item extends z.ZodType>(
  collection: Collection,
  item: Item,
) =>
  z.strictObject({ collection: z.literal(collection), items: z.array(item) });

export const erlangBeamViewPageSchema = z.discriminatedUnion("collection", [
  collectionPage("atoms", atom.partial().extend(index)),
  collectionPage("exports", functionEntry.partial().extend(index)),
  collectionPage("locals", functionEntry.partial().extend(index)),
  collectionPage("imports", imported.partial().extend(index)),
  collectionPage("lambdas", lambda.partial().extend(index)),
  collectionPage("chunks", chunk.partial().extend(index)),
]);
const count = z.int().nonnegative();
/** Null counts preserve unavailable tables separately from decoded empty tables. */
export const erlangBeamSummarySchema = erlangBeamSchema
  .omit({
    chunks: true,
    atoms: true,
    exports: true,
    locals: true,
    imports: true,
    lambdas: true,
    limitations: true,
  })
  .extend({
    counts: z.strictObject({
      chunks: count,
      atoms: count.nullable(),
      exports: count.nullable(),
      locals: count.nullable().optional(),
      imports: count.nullable(),
      lambdas: count.nullable(),
    }),
    limitation_count: count,
  });
export const erlangBeamCompleteDeliveryShape = completeDelivery();
export const erlangBeamSummaryDeliveryShape = summaryDelivery(
  erlangBeamViewRequestSchema,
);
const readReport = createAnalysisViewResultReader(erlangBeamSchema);
type Table = "atoms" | "exports" | "locals" | "imports" | "lambdas" | "chunks";
type Row = NonNullable<ErlangBeam[Table]>[number];
type BeamView = z.infer<typeof erlangBeamViewRequestSchema>;

/** Select already parsed rows; original atom/lambda indexes are never repurposed. */
const selectRows = (
  source: readonly Row[],
  view: BeamView,
  context: { readonly parent_evidence_id: string },
  envelope: JsonValue,
) => {
  const names = filterSet(view.names);
  const indices = filterSet(view.indices);
  const modules = filterSet(
    view.collection === "imports" ? view.modules : undefined,
  );
  const fields = filterSet<string>(view.fields);
  const project = (row: Row, source_index: number): { source_index: number } =>
    Object.assign(pickSourceOrderedFields(row, fields), { source_index });
  const matches =
    names === undefined && modules === undefined
      ? undefined
      : (row: Row) => {
          const name = "name" in row ? row.name : row.function;
          return (
            (names === undefined || (name !== null && names.has(name))) &&
            (modules === undefined ||
              ("module" in row &&
                row.module !== null &&
                modules.has(row.module)))
          );
        };
  return selectViewPageWithSingleRowFallback(
    source,
    view,
    { matches, project, candidateIndices: indices },
    context,
    `BEAM ${view.collection}`,
    { envelope },
  );
};

/** Project retained BEAM facts without reopening files or reinterpreting chunks. */
export const projectErlangBeamView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof erlangBeamViewRequestSchema>
  >(admitted, "summary", "beam");
  if (view === undefined)
    return invalidAnalysisView(
      "BEAM Evidence supports summary and beam views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const {
    atoms,
    exports,
    locals,
    imports,
    lambdas,
    chunks,
    limitations,
    ...identity
  } = parsed.value;
  const summary = {
    ...identity,
    counts: {
      atoms: atoms?.length ?? null,
      exports: exports?.length ?? null,
      ...(locals === undefined ? {} : { locals: locals?.length ?? null }),
      imports: imports?.length ?? null,
      lambdas: lambdas?.length ?? null,
      chunks: chunks.length,
    },
    limitation_count: limitations.length,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_erlang_beam", parsed.value),
    unknowns: [
      ...Object.entries(summary.counts)
        .filter(([, count]) => count === null)
        .map(
          ([key]) =>
            `No ${key} table was decoded; runtime absence is not established.`,
        ),
      ...(locals === undefined
        ? ["This BEAM Evidence has no local function table result."]
        : []),
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary, summary.counts.chunks);
  const context = { ...shared, kind: "beam" as const, view, beam: summary };
  const rows = parsed.value[view.collection];
  const emptyPage = { collection: view.collection, items: [] };
  if (rows === null || rows === undefined)
    return ok({
      ...context,
      page: emptyPage,
      coverage: unavailableViewCoverage(),
    });
  const { items, coverage } = selectRows(rows, view, context, {
    ...context,
    page: emptyPage,
    coverage: PLACEHOLDER_COVERAGE,
  } as JsonValue);
  return ok({ ...context, page: { ...emptyPage, items }, coverage });
};

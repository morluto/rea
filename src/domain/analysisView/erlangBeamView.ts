import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { erlangBeamSchema, type ErlangBeam } from "../erlang/beam.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
  pageViewCoverage,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import { filterSet, selectViewRows } from "./selectViewRows.js";

const atom = erlangBeamSchema.shape.atoms.unwrap().element;
const exported = erlangBeamSchema.shape.exports.unwrap().element;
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
  collectionRequest("exports", exported.keyof()),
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
  collectionPage("exports", exported.partial().extend(index)),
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
    imports: true,
    lambdas: true,
    limitations: true,
  })
  .extend({
    counts: z.strictObject({
      chunks: count,
      atoms: count.nullable(),
      exports: count.nullable(),
      imports: count.nullable(),
      lambdas: count.nullable(),
    }),
    limitation_count: count,
  });
export const erlangBeamCompleteDeliveryShape = {
  detail: z.literal("complete").optional().default("complete"),
  view: z.never().exactOptional(),
};
export const erlangBeamSummaryDeliveryShape = {
  detail: z.literal("summary"),
  view: erlangBeamViewRequestSchema.exactOptional(),
};
const readReport = createAnalysisViewResultReader(erlangBeamSchema);
type Table = "atoms" | "exports" | "imports" | "lambdas" | "chunks";
type Row = NonNullable<ErlangBeam[Table]>[number];
type BeamView = z.infer<typeof erlangBeamViewRequestSchema>;

/** Select already parsed rows; original atom/lambda indexes are never repurposed. */
const selectRows = (source: readonly Row[], view: BeamView) => {
  const names = filterSet(view.names);
  const indices = filterSet(view.indices);
  const modules =
    view.collection === "imports" && view.modules !== undefined
      ? new Set(view.modules)
      : undefined;
  const fields = filterSet<string>(view.fields);
  const project = (row: Row, source_index: number) => ({
    ...Object.fromEntries(
      Object.entries(row).filter(
        ([key]) => fields === undefined || fields.has(key),
      ),
    ),
    source_index,
  });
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
  return selectViewRows(source, view, matches, project, indices);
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
  const { atoms, exports, imports, lambdas, chunks, limitations, ...identity } =
    parsed.value;
  const summary = {
    ...identity,
    counts: {
      atoms: atoms?.length ?? null,
      exports: exports?.length ?? null,
      imports: imports?.length ?? null,
      lambdas: lambdas?.length ?? null,
      chunks: chunks.length,
    },
    limitation_count: limitations.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_erlang_beam"),
    artifact: {
      path: identity.artifact.path,
      sha256: identity.artifact.sha256,
    },
    limitations: boundedViewLimitations(parent, limitations),
    unknowns: (["atoms", "exports", "imports", "lambdas"] as const)
      .filter((key) => summary.counts[key] === null)
      .map(
        (key) =>
          `No ${key} table was decoded; runtime absence is not established.`,
      ),
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary,
      coverage: completeWithinViewCoverage(chunks.length),
    });
  const rows = parsed.value[view.collection];
  if (rows === null)
    return ok({
      ...shared,
      kind: "beam" as const,
      view,
      beam: summary,
      page: { collection: view.collection, items: [] },
      coverage: unavailableViewCoverage(),
    });
  const selected = selectRows(rows, view);
  return ok({
    ...shared,
    kind: "beam" as const,
    view,
    beam: summary,
    page: { collection: view.collection, items: selected.rows },
    coverage: pageViewCoverage(
      view.offset,
      selected.rows.length,
      selected.total,
    ),
  });
};

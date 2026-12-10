import { completeSummaryView } from "./analysisViewBase.js";
import { nativeViewParentContext } from "./nativeViewContext.js";
import {
  filterSet,
  pickSourceOrderedFields,
  selectViewRows,
} from "./selectViewRows.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import type { JsonValue } from "../jsonValue.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { z } from "zod";
import {
  nativeLoadImageCheckSchema,
  nativeLoadImageObservationSchema,
  nativeLoadImageSchema,
  nativeUnsupportedLoadImageSchema,
  nativeDosMzLoadImageSchema,
  nativeDosComVerifiedComLoaderLoadImageSchema,
  nativeDosComVerifiedBinaryLoaderLoadImageSchema,
  nativeDosComMismatchLoadImageSchema,
  nativeRawLoadImageSchema,
  nativeSegmentsLoadImageSchema,
  nativeDolLoadImageSchema,
} from "../native/nativeLoadImage.js";
import { nativeAddressObservationSchema } from "../native/nativeAddress.js";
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
  pageViewCoverage,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";

const observation = nativeLoadImageObservationSchema.shape;
const rows = {
  source_files: observation.source_files.element,
  mappings: observation.mappings.element,
  relocations: observation.relocations.element,
  entry_points: z.strictObject({ address: nativeAddressObservationSchema }),
  entry_context: observation.entry_context.element,
  checks: nativeLoadImageCheckSchema,
  sections: nativeDolLoadImageSchema.shape.sections.element,
};
const defaultFields: Partial<Record<keyof typeof rows, readonly string[]>> = {
  relocations: rows.relocations
    .pick({
      address: true,
      segment: true,
      offset: true,
      status: true,
      type: true,
      symbol: true,
      values: true,
    })
    .keyof().options,
  checks: rows.checks
    .pick({ name: true, matched: true, file_offset: true, address: true })
    .keyof().options,
};
const selection = {
  ...analysisViewPageFields("native-load-image"),
  indices: z.array(z.int().nonnegative()).optional(),
};
const request = <Name extends keyof typeof rows>(name: Name) =>
  z.strictObject({
    ...selection,
    collection: z.literal(name),
    fields: z
      .array(rows[name].keyof())
      .optional()
      .describe(
        name === "relocations"
          ? "Defaults to address, segment, offset, status, type, symbol and values. Select original_bytes_hex or memory_bytes_hex explicitly."
          : name === "checks"
            ? "Defaults to name, matched, file_offset and address. Select expected or observed explicitly; these can contain complete comparison inventories."
            : "Omit to return every recorded field in each selected row.",
      ),
  });

/** Pages retain producer order and original indices within the parent Evidence. */
export const nativeLoadImageViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    request("source_files"),
    request("mappings"),
    request("relocations"),
    request("entry_points"),
    request("entry_context"),
    request("checks"),
    request("sections"),
  ],
);
const items = <Name extends keyof typeof rows>(name: Name) => {
  const records = z.array(
    z.strictObject({
      source_index: z.int().nonnegative(),
      record: rows[name].partial(),
    }),
  );
  return z.strictObject({
    collection: z.literal(name),
    rows:
      name === "checks" || name === "sections" ? records.nullable() : records,
  });
};
export const nativeLoadImageViewItemsSchema = z.discriminatedUnion(
  "collection",
  [
    items("source_files"),
    items("mappings"),
    items("relocations"),
    items("entry_points"),
    items("entry_context"),
    items("checks"),
    items("sections"),
  ],
);

const verificationDetails = { observations: true, limitations: true } as const;
const verificationWithChecks = {
  ...verificationDetails,
  checks: true,
} as const;

// Keep the format owner's verification states and small identity facts. A
// measured unsupported format must never become a verified empty check set.
export const nativeLoadImageSummarySchema = z.strictObject({
  verification: z.union([
    nativeUnsupportedLoadImageSchema.omit(verificationDetails),
    nativeDosMzLoadImageSchema.omit(verificationWithChecks),
    nativeDosComVerifiedComLoaderLoadImageSchema.omit(verificationWithChecks),
    nativeDosComVerifiedBinaryLoaderLoadImageSchema.omit(
      verificationWithChecks,
    ),
    nativeDosComMismatchLoadImageSchema.omit(verificationWithChecks),
    nativeRawLoadImageSchema.omit(verificationWithChecks),
    nativeSegmentsLoadImageSchema.omit(verificationWithChecks),
    nativeDolLoadImageSchema.omit({
      ...verificationWithChecks,
      sections: true,
    }),
  ]),
  observation: nativeLoadImageObservationSchema.pick({
    executable_format: true,
    language_id: true,
    compiler_spec_id: true,
    image_base: true,
    default_address_space: true,
  }),
  counts: z.strictObject({
    source_files: z.int().nonnegative(),
    mappings: z.int().nonnegative(),
    relocations: z.int().nonnegative(),
    entry_points: z.int().nonnegative(),
    entry_context: z.int().nonnegative(),
    metadata_recovery: z.int().nonnegative().nullable(),
    checks: z.int().nonnegative().nullable(),
    sections: z.int().nonnegative().nullable(),
  }),
});

const readReport = createAnalysisViewResultReader(nativeLoadImageSchema);

type Row = z.output<(typeof rows)[keyof typeof rows]>;
type PageRequest = z.output<typeof nativeLoadImageViewRequestSchema>;

/** Exact source indices need no inventory scan or persistent lookup index. */
const selectRows = (
  source: readonly (Row | string)[],
  view: PageRequest,
  owner: ByteBoundedPageOwner,
) => {
  const selectedFields = view.fields ?? defaultFields[view.collection];
  const fields = filterSet<string>(selectedFields);
  const project = (value: Row | string, source_index: number) => {
    const record = typeof value === "string" ? { address: value } : value;
    return {
      source_index,
      record:
        fields === undefined ? record : pickSourceOrderedFields(record, fields),
    };
  };
  const candidateIndices = filterSet(view.indices);
  const page = selectByteBoundedViewRows(
    source,
    view,
    { matches: undefined, project, candidateIndices },
    owner,
  );
  return page.ok
    ? page.value
    : selectViewRows(
        source,
        { ...view, limit: 1 },
        undefined,
        project,
        candidateIndices,
      );
};

/** Query the owner's parsed observations without reopening the target. */
export const projectNativeLoadImageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof nativeLoadImageViewRequestSchema>
  >(admitted, "summary", "native-load-image");
  if (view === undefined)
    return invalidAnalysisView(
      "Native load-image Evidence supports summary and native-load-image views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const observed = report.observations;
  const { observations: _, limitations, ...verification } = report;
  const { checks, sections, ...smallVerification } = {
    checks: undefined,
    sections: undefined,
    ...verification,
  };
  const {
    source_files,
    mappings,
    relocations,
    entry_points,
    entry_context,
    metadata_recovery,
    ...identity
  } = observed;
  const shared = {
    ...nativeViewParentContext(parent, "inspect_native_load_image"),
    limitations: boundedViewLimitations(parent, limitations),
    unknowns: [
      "Counts and pages describe retained provider observations, not complete runtime mappings or relocation behavior.",
      "Null collection counts or rows mean not recorded or not applicable, not observed absence.",
      ...(report.status === "unsupported" ? [report.reason] : []),
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, {
      verification: smallVerification,
      observation: identity,
      counts: {
        source_files: source_files.length,
        mappings: mappings.length,
        relocations: relocations.length,
        entry_points: entry_points.length,
        entry_context: entry_context.length,
        metadata_recovery: metadata_recovery?.length ?? null,
        checks: checks?.length ?? null,
        sections: sections?.length ?? null,
      },
    });

  const selected =
    view.collection === "checks"
      ? checks
      : view.collection === "sections"
        ? sections
        : observed[view.collection];
  const context = {
    ...shared,
    kind: "native-load-image" as const,
    verification_status: report.status,
    view,
  };
  const page =
    selected === undefined
      ? undefined
      : selectRows(selected, view, {
          parentEvidenceId: shared.parent_evidence_id,
          facet: `native load image ${view.collection}`,
          envelope: {
            ...context,
            items: { collection: view.collection, rows: [] },
            coverage: PLACEHOLDER_COVERAGE,
          } as JsonValue,
        });
  return ok({
    ...context,
    items: nativeLoadImageViewItemsSchema.parse({
      collection: view.collection,
      rows: page?.rows ?? null,
    }),
    coverage:
      page === undefined
        ? unavailableViewCoverage()
        : pageViewCoverage(view.offset, page.rows.length, page.total),
  });
};

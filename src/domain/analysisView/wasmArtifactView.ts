import type { JsonValue } from "../jsonValue.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { z } from "zod";
import { uniqueSorted } from "../canonicalOrdering.js";
import { ok } from "../result.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  wasmArtifactSchema,
  wasmArtifactMatchesSubject,
} from "../wasm/wasmArtifact.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  completeWithinViewCoverage,
  pageViewCoverage,
  type AnalysisViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";
import { evidenceSubjectTarget } from "../evidence.js";

/** Source forms and text from completed WASM Evidence; this never executes a VM. */
export const wasmViewRequestSchema = z.strictObject({
  kind: z.literal("wasm"),
  facet: z.enum([
    "sections",
    "imports",
    "exports",
    "candidates",
    "glue",
    "wat",
    "headers",
    "details",
    "tool_profile",
  ]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const wasmViewItemSchema = z.union([
  wasmArtifactSchema.shape.sections,
  wasmArtifactSchema.shape.imports,
  wasmArtifactSchema.shape.candidates,
  wasmArtifactSchema.shape.glue,
  wasmArtifactSchema.shape.tool_profile,
  analysisTextPageItemSchema,
]);

/** Counts are observations of the completed producer, independent of runtime semantics. */
export const wasmSummarySchema = z.strictObject({
  bytes: wasmArtifactSchema.shape.artifact.shape.bytes,
  validation: wasmArtifactSchema.shape.validation,
  debug_name_metadata: wasmArtifactSchema.shape.debug_name_metadata,
  custom_section_warnings: wasmArtifactSchema.shape.custom_section_warnings,
  available_counts: z.strictObject({
    sections: z.int().nonnegative(),
    imports: z.int().nonnegative(),
    exports: z.int().nonnegative(),
    candidates: z.int().nonnegative(),
    glue: z.int().nonnegative(),
  }),
  wat: wasmArtifactSchema.shape.wat
    .omit({ text: true })
    .extend({ code_units: z.int().nonnegative() }),
  tool_profile: wasmArtifactSchema.shape.tool_profile,
  runtime_execution: wasmArtifactSchema.shape.runtime_execution,
  network_fetch: wasmArtifactSchema.shape.network_fetch,
  limitation_count: z.int().nonnegative(),
});

const readWasmArtifact = createAnalysisViewResultReader(wasmArtifactSchema);

/** Read the exact retained WABT forms with source identity and explicit uncertainty. */
export const projectWasmArtifactView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof wasmViewRequestSchema>
  >(admitted, "summary", "wasm");
  if (view === undefined)
    return invalidAnalysisView(
      "WASM Evidence supports summary and wasm views.",
    );
  const parsed = readWasmArtifact(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  if (
    !wasmArtifactMatchesSubject(
      report.artifact,
      evidenceSubjectTarget(parent.subject),
    )
  )
    return invalidAnalysisViewSubject(
      "WASM parent Evidence subject must identify the report's file format and SHA-256.",
    );
  const limitations = uniqueSorted([
    ...parent.limitations,
    ...report.limitations,
  ]);
  const shared = {
    ...viewParentIdentity(parent, "inspect_wasm_artifact"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations,
    unknowns: [
      "Decoded WAT is not original source. Runtime behavior and network acquisition were not performed.",
      ...(report.glue.some((glue) => glue.parse_status !== "complete")
        ? [
            "Selected glue parsing is incomplete; unmatched references do not establish absence.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary")
    return ok({
      kind: "summary" as const,
      view,
      ...shared,
      summary: {
        bytes: report.artifact.bytes,
        validation: report.validation,
        debug_name_metadata: report.debug_name_metadata,
        custom_section_warnings: report.custom_section_warnings,
        available_counts: {
          sections: report.sections.length,
          imports: report.imports.length,
          exports: report.exports.length,
          candidates: report.candidates.length,
          glue: report.glue.length,
        },
        wat: {
          sha256: report.wat.sha256,
          representation: report.wat.representation,
          code_units: report.wat.text.length,
        },
        tool_profile: report.tool_profile,
        runtime_execution: report.runtime_execution,
        network_fetch: report.network_fetch,
        limitation_count: limitations.length,
      },
      coverage: completeWithinViewCoverage(
        report.sections.length + report.imports.length + report.exports.length,
      ),
    });
  const result = <Item>(item: Item, coverage: AnalysisViewCoverage) =>
    ok({ kind: "wasm" as const, view, item, coverage, ...shared });
  if (view.facet === "tool_profile") {
    if (view.offset !== 0)
      return invalidAnalysisView(
        "Singleton tool_profile requires offset 0.",
        "offset",
      );
    return result(report.tool_profile, completeWithinViewCoverage(1));
  }
  if (
    view.facet === "wat" ||
    view.facet === "headers" ||
    view.facet === "details"
  ) {
    const text = view.facet === "wat" ? report.wat.text : report[view.facet];
    const page = analysisTextPage(text, view.offset, view.limit, view.facet);
    return page.ok ? result(page.value.item, page.value.coverage) : page;
  }
  const rows = report[view.facet];
  type Row = (typeof rows)[number];
  const selected = selectByteBoundedViewRows<Row, Row>(
    rows,
    view,
    { matches: undefined, project: (row) => row },
    {
      parentEvidenceId: parent.evidenceId,
      envelope: {
        kind: "wasm",
        view,
        item: [],
        coverage: PLACEHOLDER_COVERAGE,
        ...shared,
      } as unknown as JsonValue,
      facet: `WASM ${view.facet}`,
    },
  );
  if (!selected.ok) return selected;
  const { rows: item, total } = selected.value;
  // The selector returns a subset of one homogeneous facet.
  return result(
    item as typeof rows,
    pageViewCoverage(view.offset, item.length, total),
  );
};

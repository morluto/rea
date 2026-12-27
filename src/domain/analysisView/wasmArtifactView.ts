import { completeSummaryView } from "./analysisViewBase.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { z } from "zod";
import { uniqueSorted } from "../canonicalOrdering.js";
import { ok } from "../result.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  wasmArtifactSchema,
  wasmArtifactMatchesSubject,
} from "../wasm/wasmArtifact.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  completeWithinViewCoverage,
  type AnalysisViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisTextPageItemSchema,
  byteBoundedTextItemViewSteps,
} from "./analysisViewText.js";
import { evidenceSubjectTarget } from "../evidence.js";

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

type WasmView = z.output<typeof wasmViewRequestSchema>;

export const isWasmTextFacet = (
  facet: WasmView["facet"],
): facet is "wat" | "headers" | "details" =>
  facet === "wat" || facet === "headers" || facet === "details";

const readWasmArtifact = createAnalysisViewResultReader(wasmArtifactSchema);

function* projectWasmArtifactViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<WasmView | SummaryAnalysisView>(
    admitted,
    "summary",
    "wasm",
  );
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
  const shared = {
    ...viewParentIdentity(parent, "inspect_wasm_artifact"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: uniqueSorted([...parent.limitations, ...report.limitations]),
    unknowns: [
      "Decoded WAT is not original source. Runtime behavior and network acquisition were not performed.",
      ...(report.glue.some((glue) => glue.parse_status !== "complete")
        ? [
            "Selected glue parsing is incomplete; unmatched references do not establish absence.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary") {
    const summary = {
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
      limitation_count: shared.limitations.length,
    };
    const examined =
      report.sections.length + report.imports.length + report.exports.length;
    return completeSummaryView(shared, view, summary, examined);
  }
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
  if (isWasmTextFacet(view.facet)) {
    const text = view.facet === "wat" ? report.wat.text : report[view.facet];
    return yield* byteBoundedTextItemViewSteps(
      text,
      { kind: "wasm" as const, view, ...shared },
      view.facet,
    );
  }
  const rows = report[view.facet];
  type Row = (typeof rows)[number];
  const context = { kind: "wasm", view, ...shared };
  const page = selectViewPageWithSingleRowFallback<Row, Row>(
    rows,
    view,
    { matches: undefined, project: (row) => row },
    context,
    `WASM ${view.facet}`,
  );
  return result(page.items as typeof rows, page.coverage);
}

export function* prepareWasmTextProjector(
  parent: AnalysisViewParent,
  view: WasmView,
) {
  const result = yield* projectWasmArtifactViewSteps(parent, view);
  return () => result;
}

export const projectWasmArtifactView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectWasmArtifactViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

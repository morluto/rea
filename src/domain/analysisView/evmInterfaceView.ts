import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import type { JsonValue } from "../jsonValue.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { z } from "zod";
import { uniqueSorted } from "../canonicalOrdering.js";
import { evmInterfaceSchema } from "../evm/evmInterface.js";
import { ok } from "../result.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { pageViewCoverage } from "./analysisViewCoverage.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";
import { evidenceFileTarget } from "../evidence.js";

/** Retained inferred candidates or exact text; offsets for text count UTF-16 code units. */
export const evmViewRequestSchema = z.strictObject({
  kind: z.literal("evm"),
  facet: z.enum(["functions", "bytecode_hex", "stdout", "stderr"]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const evmViewItemSchema = z.union([
  evmInterfaceSchema.shape.functions,
  analysisTextPageItemSchema,
]);

/** Complete inferred interface facts without the unrequested hex or duplicated stdout. */
export const evmSummarySchema = z.strictObject({
  artifact: evmInterfaceSchema.shape.artifact,
  bytecode: evmInterfaceSchema.shape.bytecode.omit({ hex: true }),
  evidence_kind: evmInterfaceSchema.shape.evidence_kind,
  functions: evmInterfaceSchema.shape.functions,
  discovery_completeness: evmInterfaceSchema.shape.discovery_completeness,
  runtime_execution: evmInterfaceSchema.shape.runtime_execution,
  diagnostics: evmInterfaceSchema.shape.diagnostics
    .omit({ stdout: true })
    .extend({
      stdout_code_units: z.int().nonnegative(),
    }),
  limitations: evmInterfaceSchema.shape.limitations,
});

const readEvmInterface = createAnalysisViewResultReader(evmInterfaceSchema);

/** Select already authenticated producer facts; no interpreter or provider is invoked. */
export const projectEvmInterfaceView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof evmViewRequestSchema>
  >(admitted, "summary", "evm");
  if (view === undefined)
    return invalidAnalysisView("EVM Evidence supports summary and evm views.");
  const parsed = readEvmInterface(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const subject = evidenceFileTarget(parent);
  if (
    subject == null ||
    subject.format !== "file" ||
    subject.sha256 !== report.artifact.sha256
  )
    return invalidAnalysisViewSubject(
      "EVM parent subject must identify the report's carrier format and SHA-256.",
    );
  const shared = {
    ...viewParentIdentity(parent, "inspect_evm_interface"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: uniqueSorted([...parent.limitations, ...report.limitations]),
    unknowns: [
      "Candidates remain inferred; discovery completeness, bytecode kind, hardfork and deployment authenticity are unknown. Runtime execution was not performed.",
    ],
  };
  if (view.kind === "summary") {
    const { hex: _hex, ...bytecode } = report.bytecode;
    const { stdout, ...diagnostics } = report.diagnostics;
    return completeSummaryView(
      shared,
      view,
      {
        artifact: report.artifact,
        bytecode,
        evidence_kind: report.evidence_kind,
        functions: report.functions,
        discovery_completeness: report.discovery_completeness,
        runtime_execution: report.runtime_execution,
        diagnostics: { ...diagnostics, stdout_code_units: stdout.length },
        limitations: report.limitations,
      },
      report.functions.length,
    );
  }
  if (view.facet === "functions") {
    const envelope = { kind: "evm" as const, view, ...shared };
    const { rows: item, total } =
      selectByteBoundedViewRowsWithSingleRowFallback(
        report.functions,
        view,
        { matches: undefined, project: (row) => row },
        {
          parentEvidenceId: parent.evidenceId,
          facet: "EVM interface functions",
          envelope: {
            ...envelope,
            item: [],
            coverage: PLACEHOLDER_COVERAGE,
          } as JsonValue,
        },
      );
    return ok({
      ...envelope,
      item,
      coverage: pageViewCoverage(view.offset, item.length, total),
    });
  }
  const text =
    view.facet === "bytecode_hex"
      ? report.bytecode.hex
      : report.diagnostics[view.facet];
  const page = analysisTextPage(text, view.offset, view.limit, view.facet);
  return page.ok
    ? ok({ kind: "evm" as const, view, ...page.value, ...shared })
    : page;
};

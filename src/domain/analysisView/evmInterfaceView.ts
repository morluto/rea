import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import type { JsonValue } from "../jsonValue.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { invalidAnalysisViewSubject } from "./analysisViewErrors.js";
import { z } from "zod";
import { uniqueSorted } from "../canonicalOrdering.js";
import { evmInterfaceSchema } from "../evm/evmInterface.js";
import { ok } from "../result.js";
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  inheritedViewLimitations,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisTextPageItemSchema,
  byteBoundedTextItemView,
} from "./analysisViewText.js";
import { evidenceFileTarget } from "../evidence.js";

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

export const projectEvmInterfaceView = createReportProjector(
  evmInterfaceSchema,
  ["summary", "evm"],
  "EVM Evidence supports summary and evm views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof evmViewRequestSchema>,
    report,
  ) => {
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
      limitations: uniqueSorted(
        inheritedViewLimitations(parent, report.limitations),
      ),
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
    return byteBoundedTextItemView(
      text,
      { kind: "evm" as const, view, ...shared },
      view.facet,
    );
  },
);

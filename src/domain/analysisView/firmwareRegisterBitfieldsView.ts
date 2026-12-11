import { z } from "zod";
import { ellipsisExcerpt } from "../excerpt.js";
import { firmwareRegisterBitfieldsReportSchema } from "../firmware/firmwareRegisterBitfields.js";
import { ok } from "../result.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { indexedRow, selectViewRows } from "./selectViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const firmwareRegisterBitfieldsViewRequestSchema = z.strictObject({
  kind: z.literal("firmware-register-bitfields"),
  collection: z.enum(["operations", "touched_svd_registers", "anomalies"]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(1024).default(64),
});

const sourceIndex = { source_index: z.int().nonnegative() };

export const firmwareRegisterBitfieldsViewItemsSchema = z.union([
  z.array(
    firmwareRegisterBitfieldsReportSchema.shape.operations.element.extend(
      sourceIndex,
    ),
  ),
  z.array(
    firmwareRegisterBitfieldsReportSchema.shape.touched_svd_registers.element.extend(
      sourceIndex,
    ),
  ),
  z.array(
    firmwareRegisterBitfieldsReportSchema.shape.anomalies.element.extend(
      sourceIndex,
    ),
  ),
]);

const summaryTouchedRegisterPreviewSchema = z.strictObject({
  target_address: z.string(),
  peripheral_name: z.string(),
  register_name: z.string(),
  access_count: z.int().nonnegative(),
  touched_field_count: z.int().nonnegative(),
  sample_touched_field_names: z.array(z.string()),
});

export const firmwareRegisterBitfieldsSummarySchema =
  firmwareRegisterBitfieldsReportSchema
    .pick({
      artifact: true,
      architecture: true,
      base_address: true,
      scan_range: true,
      coverage: true,
      svd_slicing: true,
      counts: true,
    })
    .extend({
      top_touched_registers: z.array(summaryTouchedRegisterPreviewSchema),
      top_anomalies: z.array(
        firmwareRegisterBitfieldsReportSchema.shape.anomalies.element,
      ),
    });

const readReport = createAnalysisViewResultReader(
  firmwareRegisterBitfieldsReportSchema,
);

export const projectFirmwareRegisterBitfieldsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    | SummaryAnalysisView
    | z.output<typeof firmwareRegisterBitfieldsViewRequestSchema>
  >(admitted, "summary", "firmware-register-bitfields");
  if (view === undefined) {
    return invalidAnalysisView(
      "Firmware register bitfields Evidence supports summary and firmware-register-bitfields views.",
    );
  }
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const context = {
    artifact: r.artifact,
    architecture: r.architecture,
    base_address: r.base_address,
    scan_range: r.scan_range,
    coverage: r.coverage,
    svd_slicing: r.svd_slicing,
    counts: r.counts,
    top_touched_registers: r.touched_svd_registers.slice(0, 8).map((reg) => ({
      target_address: reg.target_address,
      peripheral_name: ellipsisExcerpt(reg.peripheral_name, 64),
      register_name: ellipsisExcerpt(reg.register_name, 64),
      access_count: reg.access_count,
      touched_field_count: reg.touched_field_names.length,
      sample_touched_field_names: reg.touched_field_names
        .slice(0, 8)
        .map((n) => ellipsisExcerpt(n, 64)),
    })),
    top_anomalies: r.anomalies.slice(0, 8).map((anom) => ({
      ...anom,
      detail: ellipsisExcerpt(anom.detail, 160),
    })),
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_firmware_register_bitfields"),
    artifact: { path: r.artifact.path, sha256: r.artifact.sha256 },
    limitations: boundedViewLimitations(parent, r.limitations),
    unknowns: [
      "Runtime hardware register reset values, external pin levels driving read-only status bits, and DMA-initiated register mutations remain unknown from static instruction analysis.",
    ],
  };
  if (view.kind === "summary") {
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: context,
      coverage: completeWithinViewCoverage(r.operations.length),
    });
  }

  const selected =
    view.collection === "operations"
      ? selectViewRows(r.operations, view, undefined, indexedRow)
      : view.collection === "touched_svd_registers"
        ? selectViewRows(r.touched_svd_registers, view, undefined, indexedRow)
        : selectViewRows(r.anomalies, view, undefined, indexedRow);

  return ok({
    ...shared,
    kind: "firmware-register-bitfields" as const,
    view,
    register_bitfields: context,
    ...selectedViewPage(view.offset, selected),
  });
};

import { z } from "zod";
import { firmwareHardwareFootprintReportSchema } from "../firmware/firmwareHardwareFootprint.js";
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

export const firmwareHardwareFootprintViewRequestSchema = z.strictObject({
  kind: z.literal("firmware-hardware-footprint"),
  collection: z.enum([
    "architecture_candidates",
    "mmio_apertures",
    "soc_family_matches",
    "recommended_probes",
  ]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(1024).default(64),
});

const sourceIndex = { source_index: z.int().nonnegative() };

export const firmwareHardwareFootprintViewItemsSchema = z.union([
  z.array(
    firmwareHardwareFootprintReportSchema.shape.architecture_candidates.element.extend(
      sourceIndex,
    ),
  ),
  z.array(
    firmwareHardwareFootprintReportSchema.shape.mmio_apertures.element.extend(
      sourceIndex,
    ),
  ),
  z.array(
    firmwareHardwareFootprintReportSchema.shape.soc_family_matches.element.extend(
      sourceIndex,
    ),
  ),
  z.array(
    firmwareHardwareFootprintReportSchema.shape.recommended_probes.element.extend(
      sourceIndex,
    ),
  ),
]);

export const firmwareHardwareFootprintSummarySchema =
  firmwareHardwareFootprintReportSchema
    .pick({
      artifact: true,
      scan_range: true,
      coverage: true,
      active_subsystems: true,
      counts: true,
    })
    .extend({
      top_architecture:
        firmwareHardwareFootprintReportSchema.shape.architecture_candidates.element.nullable(),
      top_soc_family:
        firmwareHardwareFootprintReportSchema.shape.soc_family_matches.element.nullable(),
    });

const readReport = createAnalysisViewResultReader(
  firmwareHardwareFootprintReportSchema,
);

export const projectFirmwareHardwareFootprintView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    | SummaryAnalysisView
    | z.output<typeof firmwareHardwareFootprintViewRequestSchema>
  >(admitted, "summary", "firmware-hardware-footprint");
  if (view === undefined) {
    return invalidAnalysisView(
      "Firmware hardware footprint Evidence supports summary and firmware-hardware-footprint views.",
    );
  }
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const context = {
    artifact: r.artifact,
    scan_range: r.scan_range,
    coverage: r.coverage,
    active_subsystems: r.active_subsystems,
    counts: r.counts,
    top_architecture: r.architecture_candidates[0] ?? null,
    top_soc_family: r.soc_family_matches[0] ?? null,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_firmware_hardware_footprint"),
    artifact: { path: r.artifact.path, sha256: r.artifact.sha256 },
    limitations: boundedViewLimitations(parent, r.limitations),
    unknowns: [
      "Exact silicon part numbers, revision steppings, and external board wiring beyond observed MMIO aperture signatures remain unknown without an explicit SVD/Devicetree profile.",
    ],
  };
  if (view.kind === "summary") {
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: context,
      coverage: completeWithinViewCoverage(r.mmio_apertures.length),
    });
  }

  const selected =
    view.collection === "architecture_candidates"
      ? selectViewRows(r.architecture_candidates, view, undefined, indexedRow)
      : view.collection === "mmio_apertures"
        ? selectViewRows(r.mmio_apertures, view, undefined, indexedRow)
        : view.collection === "soc_family_matches"
          ? selectViewRows(r.soc_family_matches, view, undefined, indexedRow)
          : selectViewRows(r.recommended_probes, view, undefined, indexedRow);

  return ok({
    ...shared,
    kind: "firmware-hardware-footprint" as const,
    view,
    hardware_footprint: context,
    ...selectedViewPage(view.offset, selected),
  });
};

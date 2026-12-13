import {
  itemsPageOwner,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { z } from "zod";
import {
  firmwareMmioAccessKindSchema,
  firmwareMmioRegionKindSchema,
  firmwareMmioReportSchema,
  type FirmwareMmioAccess,
  type FirmwareMmioPeripheralGroup,
} from "../firmware/firmwareMmio.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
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
import { anomalyRow, indexedRow, selectViewRows } from "./selectViewRows.js";

const SUMMARY_TOP_GROUP_LIMIT = 16;

export const firmwareMmioViewRequestSchema = z.strictObject({
  kind: z.literal("firmware-mmio"),
  collection: z.enum(["accesses", "peripheral_groups", "anomalies"]),
  region_kind: firmwareMmioRegionKindSchema
    .optional()
    .describe("Optional exact region_kind filter."),
  peripheral_name: z
    .string()
    .min(1)
    .optional()
    .describe("Optional exact CMSIS-SVD peripheral name filter."),
  access_kind: firmwareMmioAccessKindSchema
    .optional()
    .describe("Optional exact access_kind filter; accesses only."),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(256).default(64),
});
type FirmwareMmioViewRequest = z.output<typeof firmwareMmioViewRequestSchema>;

const sourceIndex = { source_index: z.int().nonnegative() };
const { accesses, peripheral_groups } = firmwareMmioReportSchema.shape;

export const firmwareMmioViewItemsSchema = z.union([
  z.array(accesses.element.extend(sourceIndex)),
  z.array(peripheral_groups.element.extend(sourceIndex)),
  z.array(z.strictObject({ anomaly: z.string(), ...sourceIndex })),
]);

export const firmwareMmioPageContextSchema = firmwareMmioReportSchema
  .pick({
    artifact: true,
    architecture: true,
    base_address: true,
    mmio_only: true,
    scan_range: true,
    coverage: true,
    decoder: true,
    counts: true,
    svd_profile: true,
  })
  .extend({
    access_count: z.int().nonnegative(),
    peripheral_group_count: z.int().nonnegative(),
    anomaly_count: z.int().nonnegative(),
  });

const summaryGroupSchema = peripheral_groups.element.omit({
  distinct_addresses: true,
  register_names: true,
  sample_instruction_addresses: true,
});

export const firmwareMmioSummarySchema = firmwareMmioPageContextSchema.extend({
  top_peripheral_groups: z
    .array(summaryGroupSchema)
    .describe(
      `Up to ${String(SUMMARY_TOP_GROUP_LIMIT)} most-accessed peripheral groups without their address, register-name and sample lists; page complete rows with view {kind:"firmware-mmio",collection:"accesses"|"peripheral_groups"|"anomalies",offset,limit}.`,
    ),
});

const summaryGroup = ({
  distinct_addresses: _addresses,
  register_names: _names,
  sample_instruction_addresses: _samples,
  ...group
}: FirmwareMmioPeripheralGroup) => group;

const readReport = createAnalysisViewResultReader(firmwareMmioReportSchema);

const matchesFilter = (
  row: FirmwareMmioAccess | FirmwareMmioPeripheralGroup,
  view: FirmwareMmioViewRequest,
): boolean =>
  (view.region_kind === undefined || row.region_kind === view.region_kind) &&
  (view.peripheral_name === undefined ||
    row.peripheral_name === view.peripheral_name) &&
  (view.access_kind === undefined ||
    ("access_kind" in row && row.access_kind === view.access_kind));

const UNKNOWNS = [
  "Linear disassembly does not establish runtime MMU/MPU translation, peripheral clock gating, or accesses through computed pointers.",
];

/** Project summary or paged accesses, peripheral groups and anomalies from retained firmware MMIO Evidence. */
export const projectFirmwareMmioView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | FirmwareMmioViewRequest>(
    admitted,
    "summary",
    "firmware-mmio",
  );
  if (view === undefined) {
    return invalidAnalysisView(
      'Firmware MMIO Evidence supports summary and view {kind:"firmware-mmio",collection:"accesses"|"peripheral_groups"|"anomalies",offset,limit}.',
    );
  }
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const context = {
    artifact: r.artifact,
    architecture: r.architecture,
    base_address: r.base_address,
    mmio_only: r.mmio_only,
    scan_range: r.scan_range,
    coverage: r.coverage,
    decoder: r.decoder,
    counts: r.counts,
    svd_profile: r.svd_profile,
    access_count: r.accesses.length,
    peripheral_group_count: r.peripheral_groups.length,
    anomaly_count: r.anomalies.length,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_firmware_mmio", r),
    unknowns: UNKNOWNS,
  };
  if (view.kind === "summary") {
    return completeSummaryView(
      shared,
      view,
      {
        ...context,
        top_peripheral_groups: selectViewRows(
          r.peripheral_groups,
          { offset: 0, limit: SUMMARY_TOP_GROUP_LIMIT },
          undefined,
          summaryGroup,
        ).rows,
      },
      r.accesses.length,
    );
  }
  const unsupported =
    view.collection === "anomalies"
      ? (["region_kind", "peripheral_name", "access_kind"] as const)
      : view.collection === "peripheral_groups"
        ? (["access_kind"] as const)
        : ([] as const);
  const ignored = unsupported.filter((field) => view[field] !== undefined);
  if (ignored.length > 0) {
    return invalidAnalysisView(
      `Firmware MMIO collection ${view.collection} does not support ${ignored.join(", ")}; filter accesses by region_kind, peripheral_name or access_kind, and peripheral_groups by region_kind or peripheral_name.`,
      ignored[0]!,
    );
  }
  const hasFilter =
    view.region_kind !== undefined ||
    view.peripheral_name !== undefined ||
    view.access_kind !== undefined;
  const filter = hasFilter
    ? (row: FirmwareMmioAccess | FirmwareMmioPeripheralGroup) =>
        matchesFilter(row, view)
    : undefined;
  const details = { mmio: context };
  const owner = itemsPageOwner(
    parent.evidenceId,
    `firmware MMIO ${view.collection}`,
    {
      ...shared,
      kind: view.kind,
      view,
      ...details,
    },
  );
  const page = <Source, Row>(
    rows: readonly Source[],
    matches: ((row: Source) => boolean) | undefined,
    project: (row: Source, index: number) => Row,
  ) =>
    selectByteBoundedViewRowsWithSingleRowFallback(
      rows,
      view,
      { matches, project },
      owner,
    );
  const selected =
    view.collection === "accesses"
      ? page(r.accesses, filter, indexedRow)
      : view.collection === "peripheral_groups"
        ? page(r.peripheral_groups, filter, indexedRow)
        : page(r.anomalies, undefined, anomalyRow);
  return selectedReportView(shared, view, details, selected);
};

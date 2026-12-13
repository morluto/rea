import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import { squirrelPackageSchema } from "../squirrel/squirrelPackage.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";

const count = z.int().nonnegative();
const packageSchema = squirrelPackageSchema.shape.packages.element;
const setupSchema = squirrelPackageSchema.shape.setup.unwrap();
const releaseCheckStatusSchema =
  squirrelPackageSchema.shape.releases.unwrap().shape.entries.element.shape
    .check.shape.status;

/** Serialized bytes the package list may use, half the default 32 KiB agent budget. */
const PACKAGE_LIST_BYTES = 16 * 1024;

/** Payload location, package identities and check counts; member and file rows stay in the complete parent. */
export const squirrelPackageSummarySchema = squirrelPackageSchema
  .pick({ artifact: true, kind: true, flavor: true, coverage: true })
  .extend({
    setup: setupSchema
      .pick({ image_format: true, payload: true })
      .extend({ member_count: count })
      .nullable(),
    releases: z
      .strictObject({
        source: z.string().min(1),
        entry_count: count,
        malformed_line_count: count,
        /** Entry count per check status; absent statuses are omitted. */
        checks: z.partialRecord(releaseCheckStatusSchema, count),
      })
      .nullable(),
    packages: z
      .strictObject({
        items: z.array(
          packageSchema
            .pick({
              name: true,
              source: true,
              sha1: true,
              bytes: true,
              kind: true,
              flavor: true,
              identity: true,
              app_root: true,
              electron: true,
              entries: true,
              coverage: true,
            })
            .extend({ app_file_count: count, delta_part_count: count }),
        ),
        omitted: count,
      })
      .describe(
        `Leading packages within ${String(PACKAGE_LIST_BYTES)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
      ),
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(squirrelPackageSchema);

/** Summarize retained Squirrel facts without reopening the artifact. */
export const projectSquirrelPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Squirrel package Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const checks: Partial<
    Record<z.infer<typeof releaseCheckStatusSchema>, number>
  > = {};
  for (const entry of report.releases?.entries ?? [])
    checks[entry.check.status] = (checks[entry.check.status] ?? 0) + 1;
  const summary = {
    artifact: report.artifact,
    kind: report.kind,
    flavor: report.flavor,
    coverage: report.coverage,
    setup:
      report.setup === null
        ? null
        : {
            image_format: report.setup.image_format,
            payload: report.setup.payload,
            member_count: report.setup.members.length,
          },
    releases:
      report.releases === null
        ? null
        : {
            source: report.releases.source,
            entry_count: report.releases.entries.length,
            malformed_line_count: report.releases.malformed_lines.length,
            checks,
          },
    packages: byteBoundedList(
      report.packages.map(
        ({ app_files, delta_parts, nuspec: _nuspec, ...entry }) => ({
          ...entry,
          app_file_count: app_files.length,
          delta_part_count: delta_parts.length,
        }),
      ),
      PACKAGE_LIST_BYTES,
    ),
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    report.coverage.entries,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_squirrel_package"),
    artifact,
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...fields,
  });
};

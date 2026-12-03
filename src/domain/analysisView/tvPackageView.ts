import { z } from "zod";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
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
import {
  tizenPackageSchema,
  webosPackageSchema,
} from "../tvPackage/tvPackage.js";

export const tizenPackageSummarySchema = tizenPackageSchema
  .pick({
    artifact: true,
    package_kind: true,
    config_xml: true,
    signatures: true,
    coverage: true,
  })
  .extend({
    content_count: z.int().nonnegative(),
    interesting_member_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

export const webosPackageSummarySchema = webosPackageSchema
  .pick({
    artifact: true,
    package_kind: true,
    ar_members: true,
    control: true,
    appinfo: true,
    coverage: true,
  })
  .extend({
    content_count: z.int().nonnegative(),
    interesting_member_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const readTizenReport = createAnalysisViewResultReader(tizenPackageSchema);
const readWebosReport = createAnalysisViewResultReader(webosPackageSchema);
const SUMMARY_ARRAY_LIMIT = 16;
const SUMMARY_OMISSION =
  "Summary arrays are limited to 16 items; complete facts remain in parent Evidence.";

/** Summarize retained Samsung Tizen .wgt facts without reopening the archive. */
export const projectTizenPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined) {
    return invalidAnalysisView(
      "Samsung Tizen package Evidence supports the summary view.",
    );
  }
  const parsed = readTizenReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const omitted = [
    ...(report.config_xml === null
      ? []
      : [
          report.config_xml.privileges,
          report.config_xml.features,
          report.config_xml.access_origins,
          report.config_xml.metadata,
          report.config_xml.app_controls,
        ]),
    report.signatures.distributor_signatures,
    report.signatures.referenced_uris,
  ].some((items) => items.length > SUMMARY_ARRAY_LIMIT);
  const summary = {
    artifact: report.artifact,
    package_kind: report.package_kind,
    config_xml:
      report.config_xml === null
        ? null
        : {
            ...report.config_xml,
            privileges: report.config_xml.privileges.slice(
              0,
              SUMMARY_ARRAY_LIMIT,
            ),
            features: report.config_xml.features.slice(0, SUMMARY_ARRAY_LIMIT),
            access_origins: report.config_xml.access_origins.slice(
              0,
              SUMMARY_ARRAY_LIMIT,
            ),
            metadata: report.config_xml.metadata.slice(0, SUMMARY_ARRAY_LIMIT),
            app_controls: report.config_xml.app_controls.slice(
              0,
              SUMMARY_ARRAY_LIMIT,
            ),
          },
    signatures: {
      ...report.signatures,
      distributor_signatures: report.signatures.distributor_signatures.slice(
        0,
        SUMMARY_ARRAY_LIMIT,
      ),
      referenced_uris: report.signatures.referenced_uris.slice(
        0,
        SUMMARY_ARRAY_LIMIT,
      ),
    },
    coverage: report.coverage,
    content_count: report.contents.length,
    interesting_member_count: report.interesting_members.length,
    limitation_count: report.coverage.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_tizen_package"),
    artifact,
    limitations: boundedViewLimitations(
      parent,
      report.coverage.limitations,
      omitted ? [SUMMARY_OMISSION] : [],
    ),
    unknowns: [],
    ...fields,
  });
};

/** Summarize retained LG webOS .ipk facts without reopening the archive. */
export const projectWebosPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined) {
    return invalidAnalysisView(
      "LG webOS package Evidence supports the summary view.",
    );
  }
  const parsed = readWebosReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const omitted =
    report.appinfo !== null &&
    [report.appinfo.required_permissions, report.appinfo.services].some(
      (items) => items.length > SUMMARY_ARRAY_LIMIT,
    );
  const summary = {
    artifact: report.artifact,
    package_kind: report.package_kind,
    ar_members: report.ar_members,
    control: report.control,
    appinfo:
      report.appinfo === null
        ? null
        : {
            ...report.appinfo,
            required_permissions: report.appinfo.required_permissions.slice(
              0,
              SUMMARY_ARRAY_LIMIT,
            ),
            services: report.appinfo.services.slice(0, SUMMARY_ARRAY_LIMIT),
          },
    coverage: report.coverage,
    content_count: report.contents.length,
    interesting_member_count: report.interesting_members.length,
    limitation_count: report.coverage.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_webos_package"),
    artifact,
    limitations: boundedViewLimitations(
      parent,
      report.coverage.limitations,
      omitted ? [SUMMARY_OMISSION] : [],
    ),
    unknowns: [],
    ...fields,
  });
};

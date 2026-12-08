import { z } from "zod";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { boundedList, byteBoundedList } from "../boundedList.js";
import { ok } from "../result.js";
import {
  createSummaryReportReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import type { AdmittedView } from "./analysisViewShape.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryTextBound } from "./analysisViewText.js";
import {
  tizenPackageSchema,
  webosPackageSchema,
} from "../tvPackage/tvPackage.js";

const summaryFields = {
  content_count: z.int().nonnegative(),
  interesting_member_count: z.int().nonnegative(),
  limitation_count: z.int().nonnegative(),
  text_truncated: z.boolean(),
  lists_truncated: z.boolean(),
};

export const tizenPackageSummarySchema = tizenPackageSchema
  .pick({
    artifact: true,
    package_kind: true,
    config_xml: true,
    signatures: true,
    coverage: true,
  })
  .extend({
    ...summaryFields,
    distributor_signature_count: z.int().nonnegative(),
    referenced_uri_count: z.int().nonnegative(),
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
    ...summaryFields,
    ar_member_count: z.int().nonnegative(),
  });

const readTizenReport = createSummaryReportReader(
  tizenPackageSchema,
  "Samsung Tizen package Evidence supports the summary view.",
);
const readWebosReport = createSummaryReportReader(
  webosPackageSchema,
  "LG webOS package Evidence supports the summary view.",
);
const SUMMARY_TEXT_UNITS = 200;
const SUMMARY_ARRAY_LIMIT = 16;
// A count cap alone allows escaped text and multi-field rows to exceed the delivery budget.
const SUMMARY_ARRAY_BYTES = 2 * 1024;

const createSummaryBounds = () => {
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  let listsTruncated = false;
  const list = <Item, Preview>(
    values: readonly Item[],
    preview: (item: Item) => Preview,
  ): Preview[] => {
    const sample = boundedList(values, SUMMARY_ARRAY_LIMIT);
    const bounded = byteBoundedList(
      sample.items.map(preview),
      SUMMARY_ARRAY_BYTES,
    );
    listsTruncated ||= sample.omitted > 0 || bounded.omitted > 0;
    return bounded.items;
  };
  return {
    clip: text.clip,
    list,
    strings: (values: readonly string[]) =>
      list(values, (value) => text.clip(value)),
    flags: () => ({
      text_truncated: text.truncated,
      lists_truncated: listsTruncated,
    }),
    omissions: () =>
      text.truncated || listsTruncated
        ? [
            "Summary text or lists were truncated. See parent Evidence for complete values.",
          ]
        : [],
  };
};

/** Summarize retained Samsung Tizen .wgt facts without reopening the archive. */
export const projectTizenPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readTizenReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { report, view } = parsed.value;
  const { clip, list, strings, flags, omissions } = createSummaryBounds();
  const { config_xml: config, signatures } = report;
  const limitations = strings(
    boundedViewLimitations(parent, report.coverage.limitations),
  );
  const summary = {
    artifact: report.artifact,
    package_kind: report.package_kind,
    config_xml:
      config === null
        ? null
        : {
            ...config,
            path: clip(config.path),
            widget_id: clip(config.widget_id),
            widget_version: clip(config.widget_version),
            name: clip(config.name),
            content_src: clip(config.content_src),
            tizen_application:
              config.tizen_application === null
                ? null
                : {
                    id: clip(config.tizen_application.id),
                    package: clip(config.tizen_application.package),
                    required_version: clip(
                      config.tizen_application.required_version,
                    ),
                  },
            privileges: strings(config.privileges),
            features: strings(config.features),
            access_origins: list(config.access_origins, (entry) => ({
              origin: clip(entry.origin),
              subdomains: entry.subdomains,
            })),
            metadata: list(config.metadata, (entry) => ({
              key: clip(entry.key),
              value: clip(entry.value),
            })),
            app_controls: list(config.app_controls, (entry) => ({
              operation: clip(entry.operation),
              uri: clip(entry.uri),
              mime: clip(entry.mime),
              src: clip(entry.src),
            })),
          },
    signatures: {
      ...signatures,
      distributor_signatures: strings(signatures.distributor_signatures),
      referenced_uris: strings(signatures.referenced_uris),
    },
    coverage: {
      ...report.coverage,
      limitations: strings(report.coverage.limitations),
    },
    content_count: report.contents.length,
    interesting_member_count: report.interesting_members.length,
    limitation_count: report.coverage.limitations.length,
    distributor_signature_count: signatures.distributor_signatures.length,
    referenced_uri_count: signatures.referenced_uris.length,
    ...flags(),
  } satisfies z.output<typeof tizenPackageSummarySchema>;
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_tizen_package"),
    artifact,
    limitations: [...limitations, ...omissions()],
    unknowns: [],
    ...fields,
  });
};

/** Summarize retained LG webOS .ipk facts without reopening the archive. */
export const projectWebosPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readWebosReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { report, view } = parsed.value;
  const { clip, list, strings, flags, omissions } = createSummaryBounds();
  const { control, appinfo } = report;
  const limitations = strings(
    boundedViewLimitations(parent, report.coverage.limitations),
  );
  const summary = {
    artifact: report.artifact,
    package_kind: report.package_kind,
    ar_members: list(report.ar_members, (entry) => ({
      ...entry,
      name: clip(entry.name),
    })),
    control:
      control === null
        ? null
        : {
            ...control,
            path: clip(control.path),
            package: clip(control.package),
            version: clip(control.version),
            architecture: clip(control.architecture),
            maintainer: clip(control.maintainer),
            description: clip(control.description),
          },
    appinfo:
      appinfo === null
        ? null
        : {
            ...appinfo,
            path: clip(appinfo.path),
            id: clip(appinfo.id),
            version: clip(appinfo.version),
            vendor: clip(appinfo.vendor),
            type: clip(appinfo.type),
            main: clip(appinfo.main),
            title: clip(appinfo.title),
            required_permissions: strings(appinfo.required_permissions),
            services: strings(appinfo.services),
          },
    coverage: {
      ...report.coverage,
      limitations: strings(report.coverage.limitations),
    },
    content_count: report.contents.length,
    interesting_member_count: report.interesting_members.length,
    limitation_count: report.coverage.limitations.length,
    ar_member_count: report.ar_members.length,
    ...flags(),
  } satisfies z.output<typeof webosPackageSummarySchema>;
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_webos_package"),
    artifact,
    limitations: [...limitations, ...omissions()],
    unknowns: [],
    ...fields,
  });
};

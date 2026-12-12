import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import {
  delphiBinaryFieldsSchema,
  delphiBinarySchema,
  PACKAGE_MODULE_TYPES,
  PACKAGE_PRODUCERS,
  type DelphiBinaryReport,
} from "../native/delphiBinary.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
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
import { viewParentIdentity } from "./viewParentIdentity.js";

/**
 * Serialized bytes each summary list may use; the lists together stay within
 * half the default 32 KiB agent result budget.
 */
const LIST_BYTES = 6 * 1024;
const REQUIRES_BYTES = 2 * 1024;
const SECTION_BYTES = 2 * 1024;
/** Form rows and the resource entries they index share one list's allowance. */
const FORM_BYTES = 4 * 1024;
const RESOURCE_BYTES = 2 * 1024;

const count = z.int().nonnegative();
const formFields = delphiBinaryFieldsSchema.shape.forms.shape.items.element;

const boundedList = <Row extends z.ZodType>(
  row: Row,
  description: string,
  bytes = LIST_BYTES,
) =>
  z
    .strictObject({ items: z.array(row), omitted: count })
    .describe(
      `${description}, within ${String(bytes)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
    );

/**
 * Verdict, PACKAGEINFO header, scan coverage and counts; class, unit and
 * form rows stay in the parent, which inspect_analysis_view evidence-json
 * pages.
 */
export const delphiBinarySummarySchema = delphiBinaryFieldsSchema
  .pick({
    artifact: true,
    format: true,
    architecture: true,
    image_base: true,
    verdict: true,
    dvclal: true,
    packer_sections: true,
  })
  .extend({
    package_info: z
      .strictObject({
        status: z.enum(["decoded", "stopped", "malformed"]),
        offset: count,
        bytes: count,
        module_type: z.enum(PACKAGE_MODULE_TYPES).nullable(),
        producer: z.enum(PACKAGE_PRODUCERS).nullable(),
        requires: boundedList(
          z.string(),
          "Required runtime packages in PACKAGEINFO order",
          REQUIRES_BYTES,
        ),
        unit_count: count,
        /** `max_package_entries` when the entries were cut short. */
        stop_reason: z.literal("max_package_entries").nullable(),
        reason: z.string().nullable(),
      })
      .nullable(),
    vmt: z.strictObject({
      layouts: delphiBinaryFieldsSchema.shape.vmt.shape.layouts,
      coverage: delphiBinaryFieldsSchema.shape.vmt.shape.coverage.extend({
        sections: boundedList(
          z.string(),
          "Sections whose bytes were scanned for self-pointers, in section-table order",
          SECTION_BYTES,
        ),
      }),
      class_count: count,
      published_method_count: count,
      published_field_count: count,
      units: boundedList(
        z.strictObject({ name: z.string(), class_count: count }),
        "Class counts by RTTI unit, most classes first",
      ),
    }),
    forms: z.strictObject({
      coverage: delphiBinaryFieldsSchema.shape.forms.shape.coverage,
      resources: boundedList(
        delphiBinaryFieldsSchema.shape.forms.shape.resources.element,
        "RT_RCDATA entries holding forms, which form rows name by resource_index",
        RESOURCE_BYTES,
      ),
      items: boundedList(
        formFields
          .pick({
            resource_index: true,
            offset: true,
            bytes: true,
            status: true,
            stop_reason: true,
            root_class: true,
            root_name: true,
            root_class_vmt_rva: true,
          })
          .extend({ object_count: count, event_handler_count: count }),
        "Forms in resource order",
        FORM_BYTES,
      ),
    }),
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(delphiBinarySchema);

const packageSummary = (
  info: DelphiBinaryReport["package_info"],
): z.output<typeof delphiBinarySummarySchema>["package_info"] =>
  info === null
    ? null
    : info.status !== "malformed"
      ? {
          status: info.status,
          offset: info.offset,
          bytes: info.bytes,
          module_type: info.module_type,
          producer: info.producer,
          requires: byteBoundedList(info.requires, REQUIRES_BYTES),
          unit_count: info.units.length,
          stop_reason: info.status === "stopped" ? info.stop_reason : null,
          reason: null,
        }
      : {
          status: "malformed",
          offset: info.offset,
          bytes: info.bytes,
          module_type: null,
          producer: null,
          requires: { items: [], omitted: 0 },
          unit_count: 0,
          stop_reason: null,
          reason: info.reason,
        };

const unitCounts = (classes: DelphiBinaryReport["vmt"]["classes"]) => {
  const counts = new Map<string, number>();
  for (const entry of classes)
    if (entry.unit_name !== null)
      counts.set(entry.unit_name, (counts.get(entry.unit_name) ?? 0) + 1);
  return [...counts]
    .map(([name, classCount]) => ({ name, class_count: classCount }))
    .sort(
      (left, right) =>
        right.class_count - left.class_count ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
    );
};

/** Summarize retained Delphi facts without reopening the image. */
export const projectDelphiBinaryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Delphi binary Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const { classes } = report.vmt;
  const summary: z.output<typeof delphiBinarySummarySchema> = {
    artifact: report.artifact,
    format: report.format,
    architecture: report.architecture,
    image_base: report.image_base,
    verdict: report.verdict,
    dvclal: report.dvclal,
    packer_sections: report.packer_sections,
    package_info: packageSummary(report.package_info),
    vmt: {
      layouts: report.vmt.layouts,
      coverage: {
        ...report.vmt.coverage,
        sections: byteBoundedList(report.vmt.coverage.sections, SECTION_BYTES),
      },
      class_count: classes.length,
      published_method_count: classes.reduce(
        (total, entry) => total + entry.published_methods.length,
        0,
      ),
      published_field_count: classes.reduce(
        (total, entry) => total + entry.published_fields.length,
        0,
      ),
      units: byteBoundedList(unitCounts(classes), LIST_BYTES),
    },
    forms: {
      coverage: report.forms.coverage,
      resources: byteBoundedList(report.forms.resources, RESOURCE_BYTES),
      items: byteBoundedList(
        report.forms.items.map((form) => ({
          resource_index: form.resource_index,
          offset: form.offset,
          bytes: form.bytes,
          status: form.status,
          stop_reason: form.stop_reason,
          root_class: form.root_class,
          root_name: form.root_name,
          root_class_vmt_rva: form.root_class_vmt_rva,
          object_count: form.objects.length,
          event_handler_count: form.event_handlers.length,
        })),
        FORM_BYTES,
      ),
    },
    limitation_count: report.limitations.length,
  };
  return ok({
    ...viewParentIdentity(parent, "inspect_delphi_binary"),
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...artifactSummaryViewFields(
      view,
      summary,
      classes.length + report.forms.items.length,
    ),
  });
};

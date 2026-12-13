import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import {
  autoitAutohotkeyFieldsSchema,
  autoitAutohotkeySchema,
  countTextLines,
  type AutohotkeyScript,
} from "../native/autoitAutohotkey.js";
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

/** Serialized bytes of each list; together at most half the default 32 KiB agent budget. */
const SCRIPT_LIST_BYTES = 12 * 1024;
const CONTAINER_LIST_BYTES = 3 * 1024;
const PACKER_SECTION_BYTES = 1024;

const count = z.int().nonnegative();

const boundedItems = <Item extends z.ZodType>(item: Item, bytes: number) =>
  z
    .strictObject({ items: z.array(item), omitted: count })
    .describe(
      `Leading items within ${String(bytes)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
    );

/**
 * Verdict, containers and script facts; script text stays in the parent,
 * which inspect_analysis_view evidence-json pages.
 */
export const autoitAutohotkeySummarySchema = autoitAutohotkeyFieldsSchema
  .pick({
    artifact: true,
    format: true,
    architecture: true,
    verdict: true,
  })
  .extend({
    autoit_containers: boundedItems(
      autoitAutohotkeyFieldsSchema.shape.autoit_containers.element,
      CONTAINER_LIST_BYTES,
    ),
    packer_sections: boundedItems(
      autoitAutohotkeyFieldsSchema.shape.packer_sections.element,
      PACKER_SECTION_BYTES,
    ),
    autohotkey_scripts: boundedItems(
      z.strictObject({
        resource:
          autoitAutohotkeyFieldsSchema.shape.autohotkey_scripts.element.shape
            .resource,
        offset: count,
        bytes: count,
        sha256: z.string(),
        compiler_version: z.string().nullable(),
        encoding: z.enum(["utf-8", "not-utf-8"]),
        text_omitted:
          autoitAutohotkeyFieldsSchema.shape.autohotkey_scripts.element.shape
            .text_omitted,
        /** Text lines; null when the report has no text for the script. */
        lines: count.nullable(),
      }),
      SCRIPT_LIST_BYTES,
    ),
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(autoitAutohotkeySchema);

const lineCount = (script: AutohotkeyScript): number | null =>
  script.text === null ? null : countTextLines(script.text);

/** Summarize retained compiled-script facts without reopening the image. */
export const projectAutoitAutohotkeyView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "AutoIt and AutoHotkey Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const summary: z.output<typeof autoitAutohotkeySummarySchema> = {
    artifact: report.artifact,
    format: report.format,
    architecture: report.architecture,
    verdict: report.verdict,
    autoit_containers: byteBoundedList(
      report.autoit_containers,
      CONTAINER_LIST_BYTES,
    ),
    packer_sections: byteBoundedList(
      report.packer_sections,
      PACKER_SECTION_BYTES,
    ),
    autohotkey_scripts: byteBoundedList(
      report.autohotkey_scripts.map((script) => ({
        resource: script.resource,
        offset: script.offset,
        bytes: script.bytes,
        sha256: script.sha256,
        compiler_version: script.compiler_version,
        encoding: script.encoding,
        text_omitted: script.text_omitted,
        lines: lineCount(script),
      })),
      SCRIPT_LIST_BYTES,
    ),
    limitation_count: report.limitations.length,
  };
  return ok({
    ...viewParentIdentity(parent, "inspect_autoit_autohotkey"),
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...artifactSummaryViewFields(
      view,
      summary,
      report.autohotkey_scripts.length + report.autoit_containers.length,
    ),
  });
};

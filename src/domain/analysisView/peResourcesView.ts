import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import {
  peResourcesSchema,
  type PeResourceIdentity,
  type PeResources,
} from "../native/peResources.js";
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
 * Serialized bytes each count list may use. Named types and languages are
 * caller bytes, so a list is bounded; the two lists together stay within half
 * the default 32 KiB agent result budget.
 */
const COUNT_LIST_BYTES = 8 * 1024;

const count = z.int().nonnegative();

/** A resource identity without its file location: a numeric ID or exact UTF-16 name. */
const identitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("id"), id: count }),
  z.strictObject({
    kind: z.literal("name"),
    name: z.string(),
    utf16le_hex: z.string(),
  }),
]);
type Identity = z.output<typeof identitySchema>;

const countList = <Row extends z.ZodType>(row: Row, description: string) =>
  z
    .strictObject({ items: z.array(row), omitted: count })
    .describe(
      `${description} in first-seen resource order, within ${String(COUNT_LIST_BYTES)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
    );

/** Image identity, coverage and counts; directory, resource and icon rows stay in the parent. */
export const peResourcesSummarySchema = peResourcesSchema
  .pick({
    artifact: true,
    format: true,
    machine: true,
    directory: true,
    coverage: true,
  })
  .extend({
    directory_count: count,
    resource_count: count,
    icon_group_count: count,
    delphi_form_count: count,
    types: countList(
      z.strictObject({ type: identitySchema, resource_count: count }),
      "Resource counts by type",
    ),
    languages: countList(
      z.strictObject({ language: identitySchema, resource_count: count }),
      "Resource counts by language",
    ),
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(peResourcesSchema);

const summaryIdentity = (identity: PeResourceIdentity): Identity =>
  identity.kind === "id"
    ? identity
    : {
        kind: "name",
        name: identity.name,
        utf16le_hex: identity.utf16le_hex,
      };

/** Count resources per identity; names are keyed by their exact UTF-16 bytes. */
const countBy = (
  resources: PeResources["resources"],
  key: "type" | "language",
): readonly (readonly [Identity, number])[] => {
  const counts = new Map<string, [Identity, number]>();
  for (const resource of resources) {
    const identity = resource[key];
    const id =
      identity.kind === "id"
        ? `id:${String(identity.id)}`
        : `name:${identity.utf16le_hex}`;
    const entry = counts.get(id);
    if (entry === undefined) counts.set(id, [summaryIdentity(identity), 1]);
    else entry[1] += 1;
  }
  return [...counts.values()];
};

/** Summarize retained PE resource facts without reopening the image. */
export const projectPeResourcesView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "PE resource Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const summary: z.output<typeof peResourcesSummarySchema> = {
    artifact: report.artifact,
    format: report.format,
    machine: report.machine,
    directory: report.directory,
    coverage: report.coverage,
    directory_count: report.directories.length,
    resource_count: report.resources.length,
    icon_group_count: report.icon_groups.length,
    delphi_form_count: report.delphi_forms.length,
    types: byteBoundedList(
      countBy(report.resources, "type").map(([type, resource_count]) => ({
        type,
        resource_count,
      })),
      COUNT_LIST_BYTES,
    ),
    languages: byteBoundedList(
      countBy(report.resources, "language").map(
        ([language, resource_count]) => ({ language, resource_count }),
      ),
      COUNT_LIST_BYTES,
    ),
    limitation_count: report.limitations.length,
  };
  return ok({
    ...viewParentIdentity(parent, "inspect_pe_resources"),
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...artifactSummaryViewFields(view, summary, report.resources.length),
  });
};

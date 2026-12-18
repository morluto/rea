import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import {
  peResourcesSchema,
  type PeResourceIdentity,
  type PeResources,
} from "../native/peResources.js";
import { artifactSummaryView } from "./analysisViewBase.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

const COUNT_LIST_BYTES = 8 * 1024;

const count = z.int().nonnegative();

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

const summaryIdentity = (identity: PeResourceIdentity): Identity =>
  identity.kind === "id"
    ? identity
    : {
        kind: "name",
        name: identity.name,
        utf16le_hex: identity.utf16le_hex,
      };

const countBy = <Key extends "type" | "language">(
  resources: PeResources["resources"],
  key: Key,
) => {
  type Row = Record<Key, Identity> & { resource_count: number };
  const counts = new Map<number | string, Row>();
  for (const resource of resources) {
    const identity = resource[key];
    const id = identity.kind === "id" ? identity.id : identity.utf16le_hex;
    const entry = counts.get(id);
    if (entry === undefined)
      counts.set(id, {
        [key]: summaryIdentity(identity),
        resource_count: 1,
      } as Row);
    else entry.resource_count += 1;
  }
  return byteBoundedList([...counts.values()], COUNT_LIST_BYTES);
};

export const projectPeResourcesView = createSummaryReportProjector(
  peResourcesSchema,
  "PE resource Evidence supports the summary view.",
  (parent, view, report) => {
    const summary: z.output<typeof peResourcesSummarySchema> = {
      artifact: report.artifact,
      format: report.format,
      machine: report.machine,
      directory: report.directory,
      coverage: report.coverage,
      directory_count: report.directories.length,
      resource_count: report.resources.length,
      icon_group_count: report.icon_groups.length,
      types: countBy(report.resources, "type"),
      languages: countBy(report.resources, "language"),
      limitation_count: report.limitations.length,
    };
    return artifactSummaryView(parent, view, {
      operation: "inspect_pe_resources",
      summary,
      examined: report.resources.length,
      reportLimitations: report.limitations,
    });
  },
);

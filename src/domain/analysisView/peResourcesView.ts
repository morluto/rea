import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { byteBoundedList } from "../boundedList.js";
import {
  peResourcesSchema,
  type PeResourceIdentity,
} from "../native/peResources.js";
import { artifactSummaryView } from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

const COUNT_LIST_BYTES = 8 * 1024;
const ROWS_PER_CHECKPOINT = 64;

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

type CountKey = "type" | "language";
type CountRow<Key extends CountKey> = Record<Key, Identity> & {
  resource_count: number;
};

const countIdentity = <Key extends CountKey>(
  counts: Map<number | string, CountRow<Key>>,
  key: Key,
  identity: PeResourceIdentity,
): void => {
  const id = identity.kind === "id" ? identity.id : identity.utf16le_hex;
  const entry = counts.get(id);
  if (entry === undefined)
    counts.set(id, {
      [key]: summaryIdentity(identity),
      resource_count: 1,
    } as CountRow<Key>);
  else entry.resource_count += 1;
};

const { directories, resources, icon_groups, limitations } =
  peResourcesSchema.shape;
const headerAnomalies = peResourcesSchema.shape.header_anomalies.unwrap();
const { images } = icon_groups.element.shape;
const { candidate_resource_indices } = images.element.shape;
const reportHeader = peResourcesSchema.extend({
  directories: z.unknown(),
  resources: z.unknown(),
  icon_groups: z.unknown(),
  header_anomalies: z.unknown(),
  limitations: z.unknown(),
});
const groupHeader = icon_groups.element.extend({ images: z.unknown() });
const imageHeader = images.element.extend({
  candidate_resource_indices: z.unknown(),
});

type RowPath = readonly PropertyKey[];
type Issues = z.core.$ZodIssue[];
type CheckRow = (value: unknown, path: RowPath) => void | Generator<void, void>;

const checkValue = <Value>(
  schema: z.ZodType<Value>,
  value: unknown,
  path: RowPath,
  issues: Issues,
): Value | undefined => {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
  return undefined;
};

function* checkRows(
  schema: z.ZodArray<z.ZodType>,
  value: unknown,
  path: RowPath,
  issues: Issues,
  checkRow?: CheckRow,
): Generator<void, number> {
  if (!Array.isArray(value)) {
    checkValue(schema, value, path, issues);
    return 0;
  }
  let index = 0;
  for (const row of value) {
    if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
    const rowPath = [...path, index++];
    if (checkRow === undefined)
      checkValue(schema.element, row, rowPath, issues);
    else {
      const steps = checkRow(row, rowPath);
      if (steps !== undefined) yield* steps;
    }
  }
  return index;
}

type Summary = z.output<typeof peResourcesSummarySchema>;

const readPeResourceSummary = createReportStepsReader<{
  summary: Summary;
  limitations: string[];
}>(function* (source) {
  const header = reportHeader.safeParse(source);
  if (!isRecord(source))
    return { success: false, error: header.error ?? new z.ZodError([]) };
  const issues = header.success ? [] : [...header.error.issues];
  const types = new Map<number | string, CountRow<"type">>();
  const languages = new Map<number | string, CountRow<"language">>();
  const messages: string[] = [];
  const directory_count = yield* checkRows(
    directories,
    source.directories,
    ["directories"],
    issues,
  );
  const resource_count = yield* checkRows(
    resources,
    source.resources,
    ["resources"],
    issues,
    (value, path) => {
      const resource = checkValue(resources.element, value, path, issues);
      if (resource === undefined) return;
      countIdentity(types, "type", resource.type);
      countIdentity(languages, "language", resource.language);
    },
  );
  const icon_group_count = yield* checkRows(
    icon_groups,
    source.icon_groups,
    ["icon_groups"],
    issues,
    function* (value, path) {
      const group = checkValue(groupHeader, value, path, issues);
      if (group === undefined) return;
      yield* checkRows(
        images,
        group.images,
        [...path, "images"],
        issues,
        function* (value, path) {
          const image = checkValue(imageHeader, value, path, issues);
          if (image === undefined) return;
          yield* checkRows(
            candidate_resource_indices,
            image.candidate_resource_indices,
            [...path, "candidate_resource_indices"],
            issues,
          );
        },
      );
    },
  );
  if (source.header_anomalies !== undefined)
    yield* checkRows(
      headerAnomalies,
      source.header_anomalies,
      ["header_anomalies"],
      issues,
    );
  const limitation_count = yield* checkRows(
    limitations,
    source.limitations,
    ["limitations"],
    issues,
    (value, path) => {
      const message = checkValue(limitations.element, value, path, issues);
      if (message !== undefined) messages.push(message);
    },
  );
  if (!header.success || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, format, machine, directory, coverage } = header.data;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        format,
        machine,
        directory,
        coverage,
        directory_count,
        resource_count,
        icon_group_count,
        types: byteBoundedList([...types.values()], COUNT_LIST_BYTES),
        languages: byteBoundedList([...languages.values()], COUNT_LIST_BYTES),
        limitation_count,
      },
      limitations: messages,
    },
  };
});

export function* projectPeResourcesViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "PE resource Evidence supports the summary view.",
    );
  const report = yield* readPeResourceSummary(parent);
  if (!report.ok) return report;
  return artifactSummaryView(parent, view, {
    operation: "inspect_pe_resources",
    summary: report.value.summary,
    examined: report.value.summary.resource_count,
    limitations: yield* boundedViewLimitationsSteps(
      parent,
      report.value.limitations,
    ),
  });
}

export const projectPeResourcesView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectPeResourcesViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

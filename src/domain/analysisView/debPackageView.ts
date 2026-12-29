import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import {
  DEB_RELATIONSHIP_FIELDS,
  debPackageSchema,
} from "../deb/debPackage.js";
import {
  parseElementSteps,
  type SafeParseOutcome,
  type SafeParseSteps,
} from "../zodCollectionSteps.js";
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

export const debPackageSummarySchema = debPackageSchema
  .pick({
    artifact: true,
    ar: true,
    coverage: true,
  })
  .extend({
    package: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    architecture: z.string().min(1).nullable(),
    relationship_group_count: z.int().nonnegative(),
    maintainer_script_count: z.int().nonnegative(),
    data_entry_count: z.int().nonnegative(),
    issue_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const fields = debPackageSchema.shape;
const reportHeader = debPackageSchema.extend({
  ar: z.unknown(),
  control: z.unknown(),
  data_entries: z.unknown(),
  issues: z.unknown(),
  limitations: z.unknown(),
});
const arHeader = fields.ar.extend({
  members: z.unknown(),
  extra_member_names: z.unknown(),
});
const control = fields.control.unwrap();
const controlHeader = control.extend({
  relationships: z.unknown(),
  maintainer_scripts: z.unknown(),
});
const relationships = control.shape.relationships;
const relationshipHeader = relationships.extend(
  Object.fromEntries(
    DEB_RELATIONSHIP_FIELDS.map((field) => [field, z.unknown()]),
  ),
);
const groupSchema = relationships.shape.depends.unwrap().element;
const dependencySchema = groupSchema.element;
const dependencyHeader = dependencySchema.extend({
  arch_restriction: z.unknown(),
});
const restriction = dependencySchema.shape.arch_restriction.unwrap();
const restrictionHeader = restriction.extend({ architectures: z.unknown() });

type Summary = z.output<typeof debPackageSummarySchema>;
type Issues = z.core.$ZodIssue[];
type Path = readonly PropertyKey[];
type Dependency = z.output<typeof dependencySchema>;

const parseOutcome = <Value>(
  data: Value,
  issues: Issues,
): SafeParseOutcome<Value> =>
  issues.length === 0
    ? { success: true, data }
    : { success: false, error: new z.ZodError(issues) };

const appendIssues = (issues: Issues, error: z.ZodError, path: Path): void => {
  for (const issue of error.issues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
};

function* readArray<Row>(
  schema: z.ZodArray<z.ZodType<Row>>,
  value: unknown,
  path: Path,
  issues: Issues,
  element: z.ZodType<Row> | SafeParseSteps<Row> = schema.element,
): Generator<void, Row[]> {
  if (Array.isArray(value) && value.length > 0)
    return yield* parseElementSteps(
      element,
      value,
      path,
      issues,
      undefined,
      false,
    );
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  appendIssues(issues, parsed.error, path);
  return [];
}

function* readDependency(
  input: unknown,
): ReturnType<SafeParseSteps<Dependency>> {
  const parsed = dependencyHeader.safeParse(input);
  if (!parsed.success) return parsed;
  const { arch_restriction, ...header } = parsed.data;
  if (arch_restriction === null)
    return { success: true, data: { ...header, arch_restriction } };
  const arch = restrictionHeader.safeParse(arch_restriction);
  const issues: Issues = [];
  if (!arch.success) {
    appendIssues(issues, arch.error, ["arch_restriction"]);
    return { success: false, error: new z.ZodError(issues) };
  }
  const architectures = yield* readArray(
    restriction.shape.architectures,
    arch.data.architectures,
    ["arch_restriction", "architectures"],
    issues,
  );
  return parseOutcome(
    { ...header, arch_restriction: { ...arch.data, architectures } },
    issues,
  );
}

function* readGroup(input: unknown): ReturnType<SafeParseSteps<Dependency[]>> {
  const issues: Issues = [];
  const alternatives = yield* readArray(
    groupSchema,
    input,
    [],
    issues,
    readDependency,
  );
  return parseOutcome(alternatives, issues);
}

function* readArchive(
  input: unknown,
  issues: Issues,
): Generator<void, Summary["ar"] | undefined> {
  const header = arHeader.safeParse(input);
  if (!header.success) appendIssues(issues, header.error, ["ar"]);
  if (!isRecord(input)) return undefined;
  const members = yield* readArray(
    fields.ar.shape.members,
    input.members,
    ["ar", "members"],
    issues,
  );
  const extra_member_names = yield* readArray(
    fields.ar.shape.extra_member_names,
    input.extra_member_names,
    ["ar", "extra_member_names"],
    issues,
  );
  return header.success
    ? { ...header.data, members, extra_member_names }
    : undefined;
}

type ControlSummary = Pick<
  Summary,
  | "package"
  | "version"
  | "architecture"
  | "relationship_group_count"
  | "maintainer_script_count"
>;

function* readControl(
  input: unknown,
  issues: Issues,
): Generator<void, ControlSummary> {
  const header = input === null ? undefined : controlHeader.safeParse(input);
  if (header?.success === false)
    appendIssues(issues, header.error, ["control"]);
  let relationship_group_count = 0;
  let maintainer_script_count = 0;
  if (isRecord(input)) {
    const related = relationshipHeader.safeParse(input.relationships);
    if (!related.success)
      appendIssues(issues, related.error, ["control", "relationships"]);
    if (isRecord(input.relationships)) {
      for (const field of DEB_RELATIONSHIP_FIELDS) {
        const groups = input.relationships[field];
        if (groups === null) continue;
        relationship_group_count += (yield* readArray(
          relationships.shape[field].unwrap(),
          groups,
          ["control", "relationships", field],
          issues,
          readGroup,
        )).length;
      }
    }
    maintainer_script_count = (yield* readArray(
      control.shape.maintainer_scripts,
      input.maintainer_scripts,
      ["control", "maintainer_scripts"],
      issues,
    )).length;
  }
  return {
    package: header?.data?.package ?? null,
    version: header?.data?.version?.raw ?? null,
    architecture: header?.data?.architecture ?? null,
    relationship_group_count,
    maintainer_script_count,
  };
}

const readDebPackageSummary = createReportStepsReader<{
  summary: Summary;
  limitations: string[];
}>(function* (source) {
  const header = reportHeader.safeParse(source);
  if (!isRecord(source))
    return { success: false, error: header.error ?? new z.ZodError([]) };
  const issues = header.success ? [] : [...header.error.issues];
  const ar = yield* readArchive(source.ar, issues);
  const identity = yield* readControl(source.control, issues);
  const data_entry_count = (yield* readArray(
    fields.data_entries,
    source.data_entries,
    ["data_entries"],
    issues,
  )).length;
  const issue_count = (yield* readArray(
    fields.issues,
    source.issues,
    ["issues"],
    issues,
  )).length;
  const limitations = yield* readArray(
    fields.limitations,
    source.limitations,
    ["limitations"],
    issues,
  );
  if (!header.success || ar === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, coverage } = header.data;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        ar,
        coverage,
        ...identity,
        data_entry_count,
        issue_count,
        limitation_count: limitations.length,
      },
      limitations,
    },
  };
});

export function* projectDebPackageViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Debian package Evidence supports the summary view.",
    );
  const report = yield* readDebPackageSummary(parent);
  if (!report.ok) return report;
  const { summary, limitations } = report.value;
  return artifactSummaryView(parent, view, {
    operation: "inspect_deb_package",
    summary,
    examined: summary.data_entry_count,
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
  });
}

export const projectDebPackageView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectDebPackageViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

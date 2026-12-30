import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { byteBoundedMappedList } from "../boundedList.js";
import { squirrelPackageSchema } from "../squirrel/squirrelPackage.js";
import {
  arrayContainerSchema,
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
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

const count = z.int().nonnegative();
const packageSchema = squirrelPackageSchema.shape.packages.element;
const setupSchema = squirrelPackageSchema.shape.setup.unwrap();
const releasesSchema = squirrelPackageSchema.shape.releases.unwrap();
const releaseEntrySchema = releasesSchema.shape.entries.element;
const releaseCheckStatusSchema = releaseEntrySchema.shape.check.shape.status;

const PACKAGE_LIST_BYTES = 16 * 1024;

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

type Summary = z.output<typeof squirrelPackageSummarySchema>;
type Path = readonly PropertyKey[];
type CheckRow = Parameters<typeof checkRowsSteps>[4];

const unparsed = z.unknown().optional();
const { packages: packagesSchema, limitations: limitationsSchema } =
  squirrelPackageSchema.shape;
const reportHeader = squirrelPackageSchema.extend({
  setup: unparsed,
  releases: unparsed,
  packages: unparsed,
  limitations: arrayContainerSchema(limitationsSchema),
});
const setupHeader = setupSchema.extend({ members: unparsed });
const releasesHeader = releasesSchema.extend({
  entries: unparsed,
  malformed_lines: unparsed,
});
const packageHeader = packageSchema.extend({
  app_files: unparsed,
  delta_parts: unparsed,
});

const summaryValidation = () => {
  const issues: z.core.$ZodIssue[] = [];
  const checkpoint = createCollectionCheckpoint();
  return {
    issues,
    check: <Value>(schema: z.ZodType<Value>, value: unknown, path: Path) =>
      checkValueAtPath(schema, value, path, issues),
    scan: (
      schema: z.ZodArray<z.ZodType>,
      value: unknown,
      path: Path,
      checkRow?: CheckRow,
    ) => checkRowsSteps(schema, value, path, issues, checkRow, checkpoint),
  };
};
type SummaryValidation = ReturnType<typeof summaryValidation>;

function* readSetup(
  input: unknown,
  { check, scan }: SummaryValidation,
): Generator<void, Summary["setup"]> {
  if (input === null) return null;
  const metadata = check(setupHeader, input, ["setup"]);
  if (!isRecord(input)) return null;
  const member_count = yield* scan(setupSchema.shape.members, input.members, [
    "setup",
    "members",
  ]);
  if (metadata === undefined) return null;
  const { image_format, payload } = metadata;
  return { image_format, payload, member_count };
}

function* readReleases(
  input: unknown,
  { check, scan }: SummaryValidation,
): Generator<void, Summary["releases"]> {
  if (input === null) return null;
  const metadata = check(releasesHeader, input, ["releases"]);
  if (!isRecord(input)) return null;
  const checks: NonNullable<Summary["releases"]>["checks"] = {};
  const entry_count = yield* scan(
    releasesSchema.shape.entries,
    input.entries,
    ["releases", "entries"],
    (row, path) => {
      const status = check(releaseEntrySchema, row, path)?.check.status;
      if (status !== undefined) checks[status] = (checks[status] ?? 0) + 1;
    },
  );
  const malformed_line_count = yield* scan(
    releasesSchema.shape.malformed_lines,
    input.malformed_lines,
    ["releases", "malformed_lines"],
  );
  if (metadata === undefined) return null;
  return { source: metadata.source, entry_count, malformed_line_count, checks };
}

function* readPackages(
  input: unknown,
  { check, scan }: SummaryValidation,
): Generator<void, Summary["packages"]> {
  const packages: {
    readonly metadata: z.output<typeof packageHeader>;
    readonly app_file_count: number;
    readonly delta_part_count: number;
  }[] = [];
  yield* scan(packagesSchema, input, ["packages"], function* (row, path) {
    const metadata = check(packageHeader, row, path);
    if (!isRecord(row)) return;
    const app_file_count = yield* scan(
      packageSchema.shape.app_files,
      row.app_files,
      [...path, "app_files"],
    );
    const delta_part_count = yield* scan(
      packageSchema.shape.delta_parts,
      row.delta_parts,
      [...path, "delta_parts"],
    );
    if (metadata !== undefined)
      packages.push({ metadata, app_file_count, delta_part_count });
  });
  return byteBoundedMappedList(
    packages,
    PACKAGE_LIST_BYTES,
    ({ metadata, ...counts }) => {
      const {
        app_files: _appFiles,
        delta_parts: _deltaParts,
        nuspec: _nuspec,
        ...entry
      } = metadata;
      return { ...entry, ...counts };
    },
  );
}

const readSquirrelSummary = createReportStepsReader<{
  summary: Summary;
  limitations: string[];
}>(function* (source) {
  const validation = summaryValidation();
  const { issues, check, scan } = validation;
  const metadata = check(reportHeader, source, []);
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  const setup = yield* readSetup(source.setup, validation);
  const releases = yield* readReleases(source.releases, validation);
  const packages = yield* readPackages(source.packages, validation);
  const limitations: string[] = [];
  if (Array.isArray(source.limitations))
    yield* scan(
      limitationsSchema,
      source.limitations,
      ["limitations"],
      (value, path) => {
        const limitation = check(limitationsSchema.element, value, path);
        if (limitation !== undefined) limitations.push(limitation);
      },
    );
  if (metadata === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, kind, flavor, coverage } = metadata;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        kind,
        flavor,
        coverage,
        setup,
        releases,
        packages,
        limitation_count: limitations.length,
      },
      limitations,
    },
  };
});

function* projectSquirrelPackageViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Squirrel package Evidence supports the summary view.",
    );
  const report = yield* readSquirrelSummary(parent);
  if (!report.ok) return report;
  const { summary, limitations } = report.value;
  return artifactSummaryView(parent, view, {
    operation: "inspect_squirrel_package",
    summary,
    examined: summary.coverage.entries,
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
  });
}

export const projectSquirrelPackageView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectSquirrelPackageViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectSquirrelPackageViewSteps },
);

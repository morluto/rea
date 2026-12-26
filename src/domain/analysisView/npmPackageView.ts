import { z } from "zod";

import { boundedList } from "../boundedList.js";
import {
  NPM_DEPENDENCY_SOURCES,
  npmPackageSchema,
  type NpmDependency,
  type NpmDependencySource,
} from "../npm/npmPackage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { artifactSummaryView } from "./analysisViewBase.js";
import { createSummaryTextBound, omissionNotice } from "./analysisViewText.js";

const SUMMARY_ROWS = 16;
const SUMMARY_TEXT_UNITS = 200;
const SUMMARY_COMMAND_UNITS = 500;

const count = z.int().nonnegative();
const { install_scripts, manifest } = npmPackageSchema.shape;
const manifestShape = manifest.unwrap().shape;

export const npmPackageSummarySchema = npmPackageSchema
  .pick({ artifact: true, coverage: true })
  .extend({
    name: manifestShape.name,
    version: manifestShape.version,
    install_scripts,
    install_script_count: count,
    outside_registry_dependencies: manifestShape.dependencies.describe(
      "Dependencies whose declared text is not a registry version, range or tag",
    ),
    dependency_counts: z.strictObject(
      Object.fromEntries(
        NPM_DEPENDENCY_SOURCES.map((source) => [source, count]),
      ) as Record<NpmDependencySource, typeof count>,
    ),
    bundle_dependency_count: count,
    content_count: count,
    content_bytes: count,
    text_truncated: z.boolean(),
    limitation_count: count,
  });

export const projectNpmPackageView = createSummaryReportProjector(
  npmPackageSchema,
  "npm package Evidence supports the summary view.",
  (parent, view, report) => {
    const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
    const dependencyCounts: Record<NpmDependencySource, number> = {
      registry: 0,
      alias: 0,
      git: 0,
      url: 0,
      path: 0,
      other: 0,
    };
    const outsideRegistry: NpmDependency[] = [];
    for (const dependency of report.manifest?.dependencies ?? []) {
      dependencyCounts[dependency.source] += 1;
      if (dependency.source !== "registry") outsideRegistry.push(dependency);
    }
    let contentBytes = 0;
    for (const { bytes } of report.contents) contentBytes += bytes;
    const scripts = boundedList(report.install_scripts, SUMMARY_ROWS);
    const dependencies = boundedList(outsideRegistry, SUMMARY_ROWS);
    const summary = {
      artifact: report.artifact,
      coverage: report.coverage,
      name: text.clip(report.manifest?.name ?? null),
      version: text.clip(report.manifest?.version ?? null),
      install_scripts: scripts.items.map((script) => ({
        ...script,
        location: text.clip(script.location),
        command: text.clip(script.command, SUMMARY_COMMAND_UNITS),
      })),
      install_script_count: report.install_scripts.length,
      outside_registry_dependencies: dependencies.items.map((dependency) => ({
        ...dependency,
        name: text.clip(dependency.name),
        spec: text.clip(dependency.spec),
      })),
      dependency_counts: dependencyCounts,
      bundle_dependency_count: report.manifest?.bundle_dependencies.length ?? 0,
      content_count: report.contents.length,
      content_bytes: contentBytes,
      text_truncated: text.truncated,
      limitation_count: report.limitations.length,
    };
    return artifactSummaryView(parent, view, {
      operation: "inspect_npm_package",
      summary,
      examined: summary.content_count,
      reportLimitations: report.limitations,
      requiredLimitations: [
        ...omissionNotice(scripts, "install scripts", parent.evidenceId),
        ...omissionNotice(
          dependencies,
          "dependencies from outside the registry",
          parent.evidenceId,
        ),
        ...text.truncationNotice(
          parent.evidenceId,
          "A name, version, address or command",
        ),
      ],
    });
  },
);

import { expect, it } from "vitest";

import { createEvidence } from "../evidence.js";
import type { NpmPackage } from "../npm/npmPackage.js";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { npmPackageSummaryViewResultSchema } from "./summarySchemas/npmPackageSummarySchema.js";

const report = (fields: Partial<NpmPackage>): NpmPackage => ({
  artifact: {
    path: "/artifacts/demo-1.0.0.tgz",
    sha256: "a".repeat(64),
    bytes: 100,
  },
  install_scripts: [],
  manifest: null,
  contents: [
    { name: "package/a.js", path: "a.js", bytes: 5 },
    { name: "package/../b.js", path: null, bytes: 7 },
  ],
  coverage: {
    status: "partial",
    entries: 2,
    examined_manifest_bytes: 0,
    bundled_packages: 0,
    bundled_packages_read: 0,
  },
  limitations: ["Package condition"],
  ...fields,
});

const summarize = (result: NpmPackage) => {
  const evidence = createEvidence(
    {
      path: result.artifact.path,
      sha256: result.artifact.sha256,
      format: "file",
    },
    { id: "rea-npm-package", name: "REA npm package reader", version: "1" },
    {
      operation: "inspect_npm_package",
      parameters: {},
      result,
      limitations: ["Parent condition"],
    },
  );
  const view = projectAnalysisView(
    {
      predicateType: evidence.predicate_type,
      evidenceId: evidence.evidence_id,
      operation: evidence.operation,
      normalizedResult: result,
      subject: evidence.subject,
      limitations: evidence.limitations,
    },
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!view.ok) throw view.error;
  return npmPackageSummaryViewResultSchema.parse(view.value);
};

it("keeps an unknown identity and partial coverage in the summary", () => {
  const view = summarize(report({}));
  expect(view.summary).toMatchObject({
    name: null,
    version: null,
    install_script_count: 0,
    dependency_counts: { registry: 0, git: 0 },
    content_count: 2,
    content_bytes: 12,
    text_truncated: false,
    limitation_count: 1,
    coverage: { status: "partial" },
  });
  expect(view.limitations).toEqual(["Package condition", "Parent condition"]);
});

it("counts every script and dependency while it shows the first ones", () => {
  const command = `node -e "${"x".repeat(600)}"`;
  const view = summarize(
    report({
      install_scripts: Array.from({ length: 17 }, (_, index) => ({
        location: index === 0 ? "." : `node_modules/p${String(index)}`,
        phase: "postinstall",
        command: index === 0 ? command : "node p.js",
        source: "package.json",
      })),
      manifest: {
        source: { name: "package/package.json", bytes: 10 },
        name: "demo",
        version: "1.0.0",
        bundle_dependencies: ["p1", "p2"],
        dependencies: [
          { group: "dependencies", name: "r", spec: "^1", source: "registry" },
          ...Array.from({ length: 17 }, (_, index) => ({
            group: "dependencies" as const,
            name: `g${String(index)}`,
            spec: "u/r",
            source: "git" as const,
          })),
        ],
      },
    }),
  );
  expect(view.summary).toMatchObject({
    name: "demo",
    version: "1.0.0",
    install_script_count: 17,
    dependency_counts: { registry: 1, git: 17 },
    bundle_dependency_count: 2,
    text_truncated: true,
  });
  const { install_scripts, outside_registry_dependencies } = view.summary;
  expect(install_scripts).toHaveLength(16);
  expect(install_scripts[0]).toMatchObject({ location: "." });
  expect(install_scripts[0]!.command.length).toBeLessThan(command.length);
  expect(outside_registry_dependencies.map(({ name }) => name)).toEqual(
    Array.from({ length: 16 }, (_, index) => `g${String(index)}`),
  );
  expect(view.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("install scripts"),
      expect.stringContaining("dependencies from outside the registry"),
    ]),
  );
});

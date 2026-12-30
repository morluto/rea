import { expect, it } from "vitest";
import type { SquirrelPackage } from "../squirrel/squirrelPackage.js";
import {
  prepareReportArrayProjector,
  projectAnalysisView,
} from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { squirrelPackageSummaryViewResultSchema } from "./summarySchemas/squirrelPackageSummarySchema.js";

const SHA1 = "c".repeat(40);
const summaryView = { kind: "summary" } as const;

const packageEntry = (
  name: string,
  files = 1,
): SquirrelPackage["packages"][number] => ({
  name,
  source: "setup-bundle",
  sha1: SHA1,
  bytes: 64,
  kind: "full",
  flavor: "squirrel",
  identity: { id: "DemoApp", version: "1.2.3" },
  nuspec: "DemoApp.nuspec",
  app_root: "lib/net45/",
  app_files: Array.from({ length: files }, (_, index) => ({
    name: `lib/net45/${String(index)}.dll`,
    path: `lib/net45/${String(index)}.dll`,
    uncompressed_size: 4,
  })),
  electron: null,
  delta_parts: [],
  entries: files + 1,
  coverage: "complete",
});

const releaseEntry = (
  filename: string,
  status: "match" | "missing",
): NonNullable<SquirrelPackage["releases"]>["entries"][number] => ({
  line: 1,
  sha1: SHA1,
  filename,
  size: 64,
  kind: "full",
  staging_percentage: null,
  check: {
    status,
    compared: null,
    observed_sha1: null,
    observed_bytes: null,
    reason: null,
  },
});

const report = {
  artifact: {
    path: "/artifacts/DemoSetup.exe",
    sha256: "a".repeat(64),
    bytes: 4096,
  },
  kind: "setup",
  flavor: "squirrel",
  setup: {
    image_format: "pe32",
    payload: {
      location: "resource",
      found_by: "DATA/131",
      offset: 512,
      bytes: 1024,
      sha256: "b".repeat(64),
      content: "bundle",
    },
    members: [
      {
        name: "Update.exe",
        path: "Update.exe",
        uncompressed_size: 8,
        compressed_size: 8,
        role: "update-exe",
        encrypted: false,
      },
    ],
  },
  releases: {
    source: "RELEASES",
    entries: [
      releaseEntry("DemoApp-1.2.3-full.nupkg", "match"),
      releaseEntry("DemoApp-1.2.2-full.nupkg", "missing"),
      releaseEntry("DemoApp-1.2.1-full.nupkg", "missing"),
    ],
    malformed_lines: [4],
  },
  packages: [packageEntry("DemoApp-1.2.3-full.nupkg", 2)],
  coverage: { status: "partial", entries: 3 },
  limitations: ["Producer limitation"],
} satisfies SquirrelPackage;

const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"d".repeat(64)}`,
  operation: "inspect_squirrel_package",
  normalizedResult,
  limitations: ["Parent limitation"],
});

it("counts each retained Squirrel collection in its summary", () => {
  const result = projectAnalysisView(parent(report), summaryView);
  if (!result.ok) throw result.error;
  const view = squirrelPackageSummaryViewResultSchema.parse(result.value);
  const {
    nuspec: _nuspec,
    app_files,
    delta_parts,
    ...entry
  } = report.packages[0]!;
  expect(view.summary).toEqual({
    artifact: report.artifact,
    kind: "setup",
    flavor: "squirrel",
    coverage: report.coverage,
    setup: {
      image_format: "pe32",
      payload: report.setup.payload,
      member_count: 1,
    },
    releases: {
      source: "RELEASES",
      entry_count: 3,
      malformed_line_count: 1,
      checks: { match: 1, missing: 2 },
    },
    packages: {
      items: [
        {
          ...entry,
          app_file_count: app_files.length,
          delta_part_count: delta_parts.length,
        },
      ],
      omitted: 0,
    },
    limitation_count: 1,
  });
  expect(view.coverage).toMatchObject({ examined: 3, total: 3 });
  expect(view.limitations).toEqual([
    "Parent limitation",
    "Producer limitation",
  ]);
});

it("shares the validation checkpoint across package file lists", () => {
  const source = parent({
    ...report,
    packages: [packageEntry("a.nupkg", 32), packageEntry("b.nupkg", 32)],
  });
  const steps = prepareReportArrayProjector(source, summaryView);
  try {
    expect(steps.next().done).toBe(false);
  } finally {
    steps.return(undefined);
  }
  expect(projectAnalysisView(source, summaryView)).toMatchObject({
    ok: true,
    value: {
      summary: {
        packages: { items: [{ app_file_count: 32 }, { app_file_count: 32 }] },
      },
    },
  });
});

it.each([
  ["setup", { setup: { ...report.setup, members: null } }, ["members"]],
  [
    "releases",
    { releases: { ...report.releases, entries: [{}] } },
    ["entries", 0, "check"],
  ],
  [
    "packages",
    { packages: [{ ...report.packages[0], sha1: "x", app_files: [5] }] },
    [0, "app_files", 0],
  ],
  [
    "packages",
    { packages: [{ ...report.packages[0], sha1: "x", app_files: [5] }] },
    [0, "sha1"],
  ],
  ["limitations", { limitations: [] }, []],
  ["limitations", { limitations: ["kept", ""] }, [1]],
] as const)(
  "refuses malformed Squirrel %s at the original path",
  (field, changes, path) => {
    expect(
      projectAnalysisView(parent({ ...report, ...changes }), summaryView),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["source", "normalized_result", field, ...path],
          }),
        ]),
      },
    });
  },
);

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { executeWorkflowFixture } from "../../support/workflowGit.js";

const coverageScript = fileURLToPath(
  new URL("../../../scripts/ci/check-timing-coverage.mjs", import.meta.url),
);

const healthyEmptyReport = {
  schemaVersion: 1,
  scan: { status: "complete", pullRequestPages: 1, workflowRunPages: 1 },
  pullRequests: [],
};
const emptyTimingManifest = {
  schemaVersion: 1,
  selection: { workflows: [{ name: "CI" }, { name: "Release" }] },
  coverage: {
    workflowsQueried: ["CI", "Release"],
    selectedRuns: 0,
    collectedRuns: 0,
  },
  errors: [],
};

it("accepts zero samples when both collectors successfully queried their sources", async () => {
  const cwd = await writeReports(
    JSON.stringify(healthyEmptyReport),
    JSON.stringify(emptyTimingManifest),
  );
  await expect(runCoverage(cwd)).resolves.toMatchObject({
    stdout:
      "CI telemetry coverage: PR health is available; job timings are available.\n",
  });
});

it("warns but does not fail when one report is absent and the other is partially collected", async () => {
  const cwd = await writeReports(
    undefined,
    JSON.stringify({
      ...emptyTimingManifest,
      coverage: {
        ...emptyTimingManifest.coverage,
        workflowsQueried: ["Release"],
      },
      errors: [{ scope: "workflow:CI", message: "API unavailable" }],
    }),
  );
  await expect(runCoverage(cwd)).resolves.toMatchObject({
    stdout:
      "::warning::CI telemetry coverage: PR health is unavailable; job timings are partial.\n",
  });
});

it.each([
  ["a workflow was not queried", { workflowsQueried: ["CI"] }, []],
  [
    "selected runs were not collected",
    { selectedRuns: 2, collectedRuns: 1 },
    [],
  ],
  ["a run reported an error", {}, [{ scope: "run", message: "jobs missing" }]],
])(
  "warns that job timings are partial when %s",
  async (_, coverage, errors) => {
    const cwd = await writeReports(
      JSON.stringify(healthyEmptyReport),
      JSON.stringify({
        ...emptyTimingManifest,
        coverage: { ...emptyTimingManifest.coverage, ...coverage },
        errors,
      }),
    );
    await expect(runCoverage(cwd)).resolves.toMatchObject({
      stdout:
        "::warning::CI telemetry coverage: PR health is available; job timings are partial.\n",
    });
  },
);

it("warns that PR health is partial when a partial scan read some pages", async () => {
  const cwd = await writeReports(
    JSON.stringify({
      ...healthyEmptyReport,
      scan: { status: "partial", pullRequestPages: 1, workflowRunPages: 0 },
    }),
    JSON.stringify(emptyTimingManifest),
  );
  await expect(runCoverage(cwd)).resolves.toMatchObject({
    stdout:
      "::warning::CI telemetry coverage: PR health is partial; job timings are available.\n",
  });
});

it("fails if both collectors wrote reports but neither read data", async () => {
  const cwd = await writeReports(
    JSON.stringify({
      ...healthyEmptyReport,
      scan: { status: "partial", pullRequestPages: 0, workflowRunPages: 0 },
    }),
    JSON.stringify({
      ...emptyTimingManifest,
      coverage: { ...emptyTimingManifest.coverage, workflowsQueried: [] },
    }),
  );
  await expect(runCoverage(cwd)).rejects.toMatchObject({
    code: 1,
    stdout:
      "::error::CI telemetry coverage: PR health is unavailable; job timings are unavailable.\n",
  });
});

it("fails if neither a missing report nor a malformed report establishes coverage", async () => {
  const cwd = await writeReports("not JSON", undefined);
  await expect(runCoverage(cwd)).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("::error::CI telemetry coverage:"),
  });
});

it("fails if a queried batch omits its collected-run count", async () => {
  const cwd = await writeReports(
    undefined,
    JSON.stringify({
      ...emptyTimingManifest,
      coverage: {
        ...emptyTimingManifest.coverage,
        collectedRuns: undefined,
      },
    }),
  );
  await expect(runCoverage(cwd)).rejects.toMatchObject({
    code: 1,
    stdout:
      "::error::CI telemetry coverage: PR health is unavailable; job timings are unavailable.\n",
  });
});

async function writeReports(health?: string, timings?: string) {
  const cwd = await createTestTempDirectory("rea-ci-timing-coverage-");
  for (const [relative, contents] of [
    [".cache/ci-pr-health/report.json", health],
    [".cache/ci-job-timings/batch-manifest.json", timings],
  ] as const) {
    if (contents === undefined) continue;
    const path = join(cwd, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return cwd;
}

function runCoverage(cwd: string) {
  return executeWorkflowFixture(process.execPath, [coverageScript], { cwd });
}

import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { parse } from "yaml";
import { z } from "zod";
import {
  conditionValue,
  stepConditionValue,
} from "../support/workflowSteps.js";

const PORTABLE_PACKAGE_TESTS = [
  "tests/boundary/filesystem/mcpRegistryPublication.test.ts",
  "tests/boundary/filesystem/npmRelease.test.ts",
  "tests/boundary/filesystem/releaseAttempt.test.ts",
  "tests/boundary/filesystem/releaseRecovery.test.ts",
  "tests/boundary/mcp/packageCatalogVerification.test.ts",
  "tests/boundary/process/releaseArtifactCanary.test.ts",
  "tests/boundary/process/windowsNativeArtifactVerifier.test.ts",
  "tests/boundary/process/windowsNativeInspectionWorkspace.test.ts",
  "tests/process-global/curatedWindowsLane.test.ts",
];
const WORKFLOW = join(".github", "workflows", "ci.yml");

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      outputs: z.object({ windows_suites: z.string().optional() }).optional(),
      strategy: z.unknown().optional(),
      steps: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string().optional(),
            env: z
              .object({
                REA_CI_WINDOWS_CURATED: z.string().optional(),
                REA_WINDOWS_TYPECHECK_CACHE: z.string().optional(),
                CI_CURATED_WINDOWS_SELECTION: z.string().optional(),
                NODE_COMPILE_CACHE: z.string().optional(),
              })
              .optional(),
            if: z.unknown().optional(),
            run: z.string().optional(),
            with: z.object({ name: z.string().optional() }).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

const curatedCommand = "node scripts/run-exact-tests.mjs ci-windows-curated ";
const isWindowsTestRun = (run: string | undefined) =>
  run?.startsWith(curatedCommand) || run?.startsWith("npx vitest run ");

const explicitPaths = async (
  lane: "windows" | "focused",
): Promise<string[]> => {
  const workflow = workflowSchema.parse(
    parse(await readFile(WORKFLOW, "utf8")),
  );
  const runs =
    lane === "windows"
      ? (workflow.jobs["windows-curated"]?.steps
          ?.map((step) => step.run)
          .filter(isWindowsTestRun) ?? [])
      : Object.values(workflow.jobs)
          .flatMap((job) => job.steps ?? [])
          .map((step) => step.run)
          .filter((value) =>
            /^(?:npm run|node --run) test:focused -- /u.test(
              value?.trim() ?? "",
            ),
          );
  expect(
    runs.length,
    `expected explicit ${lane} CI test invocations`,
  ).toBeGreaterThan(0);
  return [
    ...new Set(
      runs.flatMap(
        (run) =>
          run?.split(/\s+/).filter((token) => token.endsWith(".test.ts")) ?? [],
      ),
    ),
  ].sort();
};

const exists = async (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

describe("curated Windows test lane", () => {
  it("references only test files that exist", async () => {
    const paths = await explicitPaths("windows");
    expect(paths.length).toBeGreaterThan(0);
    const missing = await Promise.all(
      paths.map(async (path) => ((await exists(path)) ? undefined : path)),
    );
    expect(missing.filter((path) => path !== undefined)).toEqual([]);
  });

  it("runs every test the package lane names, except portable release checks", async () => {
    const { CI_LANES } = z
      .object({
        CI_LANES: z.object({
          package: z.object({
            paths: z.array(z.string()),
            earlyInputs: z.array(z.string()),
          }),
        }),
      })
      .parse(await import(pathToFileURL("scripts/ci/lanes.mjs").href));
    const named = [
      ...CI_LANES.package.paths,
      ...CI_LANES.package.earlyInputs,
    ].filter((path) => path.endsWith(".test.ts") && !path.includes("*"));
    const run = new Set(await explicitPaths("windows"));
    expect(run).toContain("src/process/WindowsBatchCommand.test.ts");
    expect([...run]).toEqual(
      expect.arrayContaining([
        "tests/boundary/providers/ghidra/ghidraClient.test.ts",
        "tests/boundary/providers/startupCloseWaiters.test.ts",
        "tests/boundary/filesystem/ghidraExecutableHeader.test.ts",
        "tests/boundary/filesystem/ghidraInstallationProperties.test.ts",
        "tests/boundary/providers/ghidra/ghidraLaunchOutcome.test.ts",
        "tests/boundary/mcp/ghidraInventoryMcp.test.ts",
        "tests/boundary/mcp/ghidraStartupCancellationMcp.test.ts",
      ]),
    );
    expect([...new Set(named)].filter((path) => !run.has(path)).sort()).toEqual(
      PORTABLE_PACKAGE_TESTS,
    );
  });

  it("installs and verifies native command ownership before the source build", async () => {
    const workflow = workflowSchema.parse(
      parse(await readFile(WORKFLOW, "utf8")),
    );
    const steps = workflow.jobs["windows-curated"]?.steps ?? [];
    const download = steps.findIndex(
      (step) => step.with?.name === "windows-native-controls",
    );
    const verify = steps.findIndex(
      (step) => step.run === "node --run verify:windows-native:artifact",
    );
    const build = steps.findIndex(
      (step) => step.run === "node --run build:cached",
    );
    expect(download).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(download);
    expect(build).toBeGreaterThan(verify);
  });

  it("executes native behavior and recovery proofs before unrelated curated tests", async () => {
    const workflow = workflowSchema.parse(
      parse(await readFile(WORKFLOW, "utf8")),
    );
    const steps = workflow.jobs["windows-curated"]?.steps ?? [];
    const build = steps.findIndex(
      (step) => step.run === "node --run build:cached",
    );
    const boundary = steps.findIndex(
      (step) => step.with?.name === "windows-process-boundary-fixture",
    );
    const native = steps.findIndex((step) =>
      step.run?.startsWith("npm run verify:windows-native -- "),
    );
    const inspectionFixture = steps.findIndex(
      (step) => step.with?.name === "windows-native-inspection-fixture",
    );
    const inspection = steps.findIndex(
      (step) =>
        step.run === "node scripts/verify-windows-native-inspection.mjs",
    );
    const curated = steps.findIndex(
      (step) =>
        step.run?.includes("src/windows/WindowsNativeLoader.test.ts") &&
        step.run.startsWith(curatedCommand),
    );
    expect(build).toBeGreaterThanOrEqual(0);
    expect(boundary).toBeGreaterThan(build);
    expect(native).toBeGreaterThan(boundary);
    expect(steps[native]?.run).toContain("process-boundary.exe");
    expect(inspectionFixture).toBeGreaterThan(native);
    expect(inspection).toBeGreaterThan(inspectionFixture);
    expect(curated).toBeGreaterThan(inspection);
  });
});

it("runs both private runtime cases before the always-run Windows cleanup", async () => {
  const workflow = workflowSchema.parse(
    parse(await readFile(WORKFLOW, "utf8")),
  );
  const steps = workflow.jobs["windows-curated"]?.steps ?? [];
  const fixture = steps.findIndex(
    (step) => step.with?.name === "windows-process-boundary-fixture",
  );
  const invocation =
    "node ./scripts/verify/windows/run-hosted-private-runtime.mjs";
  const proof = steps.findIndex((step) => step.run === invocation);
  const interrupted = steps.findIndex(
    (step) => step.run === invocation + " --interrupt-after-system-admission",
  );
  const cleanup = steps.findIndex(
    (step) =>
      step.run ===
      "./scripts/verify/windows/cleanup-hosted-private-runtime.ps1",
  );
  expect(fixture).toBeGreaterThanOrEqual(0);
  expect(proof).toBeGreaterThan(fixture);
  expect(interrupted).toBeGreaterThan(proof);
  expect(steps[proof]?.if).toBe("matrix.suite == 'capabilities'");
  expect(steps[interrupted]?.if).toBe("matrix.suite == 'capabilities'");
  expect(cleanup).toBeGreaterThan(interrupted);
  expect(steps[cleanup]?.if).toBe("always() && matrix.suite == 'capabilities'");
});

it("keeps every explicit focused CI test path executable after file moves", async () => {
  const paths = await explicitPaths("focused");
  expect(paths.length).toBeGreaterThan(0);
  const missing = await Promise.all(
    paths.map(async (path) => ((await exists(path)) ? undefined : path)),
  );
  expect(missing.filter((path) => path !== undefined)).toEqual([]);
});

it("checks Windows source independently of the built runtime and native fixtures", async () => {
  const workflow = workflowSchema.parse(
    parse(await readFile(WORKFLOW, "utf8")),
  );
  const steps = workflow.jobs["windows-curated"]?.steps ?? [];
  const baseline = workflow.jobs["package-e2e"]?.steps ?? [];
  const shared = baseline.find((step) => step.with?.name === "rea-build-cache");
  expect(shared).toBeDefined();
  expect(shared?.if).toBeUndefined();

  const compilerRow = "matrix.suite == 'typecheck'";
  const runtimeRows = "matrix.suite != 'typecheck'";
  for (const artifact of ["rea-build-cache", "windows-native-controls"]) {
    expect(steps.find((step) => step.with?.name === artifact)?.if).toBe(
      runtimeRows,
    );
  }
  for (const command of [
    "node --run verify:windows-native:artifact",
    "node --run build:cached",
  ]) {
    expect(steps.find((step) => step.run === command)?.if).toBe(runtimeRows);
  }
  expect(
    steps.find((step) => step.name === "Restore Windows typecheck cache")?.if,
  ).toBe(compilerRow);
  expect(
    steps.find(
      (step) =>
        step.run ===
        "node scripts/run-turbo.mjs run typecheck --cache-dir=.turbo/windows-typecheck",
    ),
  ).toMatchObject({
    if: compilerRow,
    env: { REA_WINDOWS_TYPECHECK_CACHE: ".turbo/windows-typecheck" },
  });
  expect(
    steps.find((step) => step.name === "Save Windows typecheck cache")?.if,
  ).toContain(
    "success() && matrix.suite == 'typecheck' && steps.npm-cache.outputs.can-save == 'true'",
  );
  const vitestRuns = steps.map((step) => step.run).filter(isWindowsTestRun);
  expect(vitestRuns).toHaveLength(2);
  for (const run of vitestRuns) {
    expect(run).toContain(
      "tests/boundary/filesystem/directoryArtifactReaderOpen.test.ts",
    );
    expect(run).toContain(
      "tests/boundary/filesystem/javascriptPackagePrecedence.test.ts",
    );
    expect(run).toContain(
      "tests/boundary/filesystem/javascriptArtifactContentIdentity.test.ts",
    );
  }
});

it("schedules Windows capability, compiler, installed package, and portable checks independently", async () => {
  const workflow = workflowSchema.parse(
    parse(await readFile(WORKFLOW, "utf8")),
  );
  const job = workflow.jobs["windows-curated"];
  const strategy = z
    .object({
      "fail-fast": z.literal(false),
      matrix: z.object({ suite: z.string() }),
    })
    .parse(job?.strategy);
  expect(workflow.jobs.changes?.outputs?.windows_suites).toBe(
    "${{ steps.plan.outputs.windows_suites }}",
  );
  for (const suites of [
    ["capabilities", "package", "portable", "typecheck"],
    ["capabilities", "package", "typecheck"],
    ["capabilities"],
  ] as const) {
    expect(
      conditionValue(strategy.matrix.suite, {
        fromJSON: JSON.parse,
        needs: {
          changes: { outputs: { windows_suites: JSON.stringify(suites) } },
        },
      }),
    ).toEqual(suites);
  }
  const steps = job?.steps ?? [];
  const conditionOf = (command: string) =>
    steps.find((step) => step.run?.includes(command))?.if;
  const curatedCapabilities =
    "matrix.suite == 'capabilities' && needs.changes.outputs.package == 'true'";
  expect(conditionOf("tests/process-global/runnerCancellation.test.ts")).toBe(
    curatedCapabilities,
  );
  const affected = z
    .string()
    .parse(conditionOf("node scripts/ci/test-group.mjs windows-selected 1/1"));
  for (const [suite, selection, outcome, passed, run] of [
    ["capabilities", "selected", "success", "true", false],
    ["capabilities", "selected", "success", "", true],
    ["capabilities", "selected", "skipped", "", true],
    ["capabilities", "selected", "skipped", "true", true],
    ["capabilities", "", "success", "", false],
    ["portable", "selected", "skipped", "", false],
  ] as const) {
    expect(
      stepConditionValue(affected, {
        matrix: { suite },
        needs: { build: { outputs: { windows_test_selection: selection } } },
        steps: { curated: { outcome, outputs: { selection_passed: passed } } },
      }),
    ).toBe(run);
  }
  const portableCommandSteps = steps.filter((step) =>
    step.run?.includes("tests/process-global/portableCommand.test.ts"),
  );
  expect(portableCommandSteps.map((step) => step.if)).toEqual([
    curatedCapabilities,
  ]);
  expect(
    steps.filter((step) => step.env?.REA_CI_WINDOWS_CURATED === "1"),
  ).toEqual(portableCommandSteps);
  expect(
    steps.filter((step) => step.env?.NODE_COMPILE_CACHE !== undefined),
  ).toEqual(portableCommandSteps);
  expect(portableCommandSteps[0]).toMatchObject({
    id: "curated",
    name: "Run curated Windows capability tests",
    env: {
      NODE_COMPILE_CACHE: "${{ runner.temp }}/vitest-bytecode",
      CI_CURATED_WINDOWS_SELECTION:
        "${{ needs.build.outputs.windows_test_selection }}",
    },
  });
  expect(portableCommandSteps[0]?.run).toContain(
    "--reporter=./scripts/ci/test-timing-reporter.mjs",
  );
  expect(portableCommandSteps[0]?.run).toMatch(
    /\nif \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}.*\$report\.selectionPassed -is \[bool\] -and \$report\.selectionPassed.*'selection_passed=true' >> \$env:GITHUB_OUTPUT/su,
  );
  expect(portableCommandSteps[0]?.run?.startsWith(curatedCommand)).toBe(true);
  expect(portableCommandSteps[0]?.run).toMatch(
    /\btests\/process-global\/portableCommand\.test\.ts\b/u,
  );
  expect(portableCommandSteps[0]?.run).not.toMatch(
    /(?:^|\s)(?:-t|--testNamePattern|--tagsFilter)(?:[=\s]|$)/u,
  );
  const inspectorSteps = steps.filter(
    (step) =>
      step.run === "node scripts/verify/inspector/runtime-observation.mjs",
  );
  expect(inspectorSteps.map((step) => step.if)).toEqual([curatedCapabilities]);
  expect(conditionOf("node scripts/verify-windows-package.mjs")).toBe(
    "matrix.suite == 'package'",
  );
  const portableSteps = steps.filter(
    (step) => step.if === "matrix.suite == 'portable'",
  );
  expect(portableSteps.map((step) => step.name)).toEqual([
    "Prepare portable runtime",
    "Verify portable runtime with Windows PowerShell 5.1",
    "Verify portable runtime with PowerShell 7",
    "Verify portable runtime from a UNC share",
  ]);
  expect(portableSteps.some((step) => step.run?.includes(".test.ts"))).toBe(
    false,
  );
  expect(conditionOf("tests/boundary/process/sourceMapUncHosts.test.ts")).toBe(
    "matrix.suite == 'package'",
  );
  expect(
    steps.find((step) => step.with?.name === "windows-capabilities")?.if,
  ).toContain("matrix.suite == 'capabilities'");
});

import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parse } from "yaml";
import { z } from "zod";
import { conditionValue } from "../support/workflowSteps.js";

const WORKFLOW = join(".github", "workflows", "ci.yml");

const workflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      strategy: z.unknown().optional(),
      steps: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string().optional(),
            if: z.unknown().optional(),
            run: z.string().optional(),
            with: z.object({ name: z.string().optional() }).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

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
          .filter((value) => value?.includes("npx vitest run")) ?? [])
      : Object.values(workflow.jobs)
          .flatMap((job) => job.steps ?? [])
          .map((step) => step.run)
          .filter((value) =>
            value?.trim().startsWith("npm run test:focused -- "),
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

  it("keeps the native multi-megabyte output regression in the lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/process/windowsOutputCapture.test.ts",
    );
  });

  it("keeps generated npm CMD shim ownership in the Windows lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/filesystem/clientCmdShimOwnership.test.ts",
    );
  });

  it("keeps the adjacent npm fallback regression in the lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/process/packageNpmInvocation.test.ts",
    );
  });

  it("keeps real Git dependency-patch admission in the Windows lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/filesystem/releaseProposal.test.ts",
    );
  });

  it("keeps Ghidra transport and MCP regressions in the Windows lane", async () => {
    const paths = [
      "tests/boundary/providers/ghidra/ghidraClientTransport.test.ts",
      "tests/boundary/mcp/ghidraInventoryMcp.test.ts",
      "tests/boundary/mcp/ghidraStartupCancellationMcp.test.ts",
    ];
    expect(await explicitPaths("windows")).toEqual(
      expect.arrayContaining(paths),
    );
  });

  it("keeps Windows environment identity and layered setup regressions in the lane", async () => {
    expect(await explicitPaths("windows")).toEqual(
      expect.arrayContaining([
        "tests/boundary/filesystem/clientConfigurationEnvironment.test.ts",
        "tests/boundary/filesystem/clientConfigurationLayeredEnvironment.test.ts",
        "tests/acceptance/setup/registrationRuntimeEnvironmentCli.test.ts",
      ]),
    );
  });

  it("keeps packed bridge verification under the retained native runtime lease in the lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/process/packedBridgeVerification.test.ts",
    );
  });

  it("keeps Windows-only path and snapshot admission cases in the lane", async () => {
    expect(await explicitPaths("windows")).toEqual(
      expect.arrayContaining([
        "src/contracts/sessionPathInputs.test.ts",
        "tests/boundary/filesystem/directAnalysisSnapshotReplay.test.ts",
        "tests/boundary/mcp/rawBinaryMcp.test.ts",
        "tests/boundary/filesystem/windowsTargetSeparators.test.ts",
        "tests/acceptance/windowsProcessModulePathsCli.test.ts",
        "tests/boundary/mcp/serverIdentity.test.ts",
        "src/process/WindowsBatchCommand.test.ts",
      ]),
    );
  });

  it("keeps advertised schema checks in the lane", async () => {
    expect(await explicitPaths("windows")).toEqual(
      expect.arrayContaining([
        "tests/boundary/mcp/advertisedDialect.test.ts",
        "tests/boundary/mcp/absoluteLocalPathSchema.test.ts",
        "tests/boundary/mcp/toolSchemaValidity.test.ts",
      ]),
    );
  });

  it("keeps Windows runner cancellation coverage in the lane", async () => {
    expect(await explicitPaths("windows")).toEqual(
      expect.arrayContaining([
        "tests/process-global/runnerCancellation.test.ts",
        "tests/process-global/windowsOwnedCommand.test.ts",
      ]),
    );
  });

  it("keeps ADB snapshot cleanup ownership coverage in the lane", async () => {
    expect(await explicitPaths("windows")).toContain(
      "tests/boundary/providers/adb/adbInputSnapshotOwnership.test.ts",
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
      (step) => step.run === "npm run verify:windows-native:artifact",
    );
    const build = steps.findIndex(
      (step) => step.run === "npm run build:cached",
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
      (step) => step.run === "npm run build:cached",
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
        step.run.includes("npx vitest run"),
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
    "npm run verify:windows-native:artifact",
    "npm run build:cached",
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
    )?.if,
  ).toBe(compilerRow);
  expect(
    steps.find((step) => step.name === "Save Windows typecheck cache")?.if,
  ).toContain(
    "success() && matrix.suite == 'typecheck' && steps.npm-cache.outputs.can-save == 'true'",
  );
  const vitestRuns = steps
    .map((step) => step.run)
    .filter((value) => value?.includes("npx vitest run"));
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
  for (const [packageLane, suites] of [
    ["true", ["capabilities", "package", "portable", "typecheck"]],
    ["false", ["capabilities"]],
  ] as const) {
    expect(
      conditionValue(strategy.matrix.suite, {
        fromJSON: JSON.parse,
        needs: { changes: { outputs: { package: packageLane } } },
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
  expect(conditionOf("node scripts/ci/test-group.mjs selected 1/1")).toBe(
    "matrix.suite == 'capabilities' && needs.build.outputs.windows_test_selection != ''",
  );
  const portableCommandSteps = steps.filter((step) =>
    step.run?.includes("tests/process-global/portableCommand.test.ts"),
  );
  expect(portableCommandSteps.map((step) => step.if)).toEqual([
    curatedCapabilities,
  ]);
  expect(portableCommandSteps[0]?.name).toBe(
    "Run curated Windows capability tests",
  );
  expect(portableCommandSteps[0]?.run).toMatch(
    /^npx vitest run .*\btests\/process-global\/portableCommand\.test\.ts\b/u,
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
  expect(
    steps
      .filter((step) => step.if === "matrix.suite == 'portable'")
      .map((step) => step.name),
  ).toEqual([
    "Prepare portable runtime",
    "Verify portable runtime with Windows PowerShell 5.1",
    "Verify portable runtime with PowerShell 7",
    "Verify portable runtime from a UNC share",
  ]);
  expect(conditionOf("tests/boundary/process/sourceMapUncHosts.test.ts")).toBe(
    "matrix.suite == 'package'",
  );
  expect(
    steps.find((step) => step.with?.name === "windows-capabilities")?.if,
  ).toContain("matrix.suite == 'capabilities'");
});

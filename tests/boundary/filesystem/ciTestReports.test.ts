import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it, vi } from "vitest";
import { z } from "zod";

import { parseTestDurations } from "../../ciTestSequencer.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";
import { scopeFlags, workflowGit } from "../../support/workflowGit.js";
import {
  conditionValue,
  readWorkflow,
  stepConditionValue,
  stepsSchema,
} from "../../support/workflowSteps.js";

vi.mock("node:zlib", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:zlib")>();
  return {
    ...original,
    zstdDecompressSync: vi.fn(original.zstdDecompressSync),
  };
});

const execute = promisify(execFile);
const script = new URL("../../../scripts/ci/test-report.mjs", import.meta.url);

const writeTimingReport = (root: string, report: unknown) =>
  writeFile(join(root, "test-timings.json"), JSON.stringify(report));

const timingHistoryPath = (root: string) =>
  join(root, ".cache/ci-test-history/test-results.json");

const expectNoTimingHistory = (root: string) =>
  expect(readFile(timingHistoryPath(root))).rejects.toMatchObject({
    code: "ENOENT",
  });

const executeTimingReport = async (
  root: string,
  environment: NodeJS.ProcessEnv = {},
) => {
  const summary = join(root, "summary.md");
  await writeFile(summary, "");
  const output = await execute(process.execPath, [fileURLToPath(script)], {
    cwd: root,
    env: {
      ...process.env,
      SHARD_RESULT: "success",
      MERGE_RESULT: "success",
      SOURCE_REQUIRED: "false",
      SOURCE_RESULT: "",
      CI_VERIFY_TEST_INVENTORY: "false",
      CI_TEST_SELECTION: "",
      CI_APPLE_SELECTED: "",
      CI_WINDOWS_SELECTED: "",
      CI_COMPARE_TEST_SHADOW: "false",
      ...environment,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  return { ...output, summary: await readFile(summary, "utf8") };
};

const pythonProducerJob = z.object({
  needs: z.union([z.string(), z.array(z.string())]),
  if: z.string(),
  steps: stepsSchema,
});

const workflow = async () =>
  z
    .object({
      jobs: z.object({
        test: z.object({
          steps: stepsSchema,
          env: z.object({ SHARD_RESULT: z.string() }),
        }),
        "test-source": z.object({ steps: stepsSchema }),
        "test-shard": z.object({ steps: stepsSchema }),
        build: z.object({ steps: stepsSchema }),
        docs: z.object({ steps: stepsSchema }),
        python: pythonProducerJob,
        static: z.object({ steps: stepsSchema }),
        "static-deep": pythonProducerJob,
      }),
    })
    .parse(await readWorkflow()).jobs;

const isTestReport = ({ run }: z.infer<typeof stepsSchema>[number]) =>
  run?.includes("scripts/ci/test-report.mjs");

it("gates portable tests on the selected results after uploading diagnostics", async () => {
  const { steps, env } = (await workflow()).test;
  const download = steps.find(
    (step) => step.with?.pattern === "vitest-report-*",
  );
  const merge = steps.findIndex((step) => step.run?.includes("test:ci:merge"));
  const upload = steps.findIndex((step) => step.with?.name === "test-results");
  const gates = steps.filter((step) => step.env?.CODE_REQUIRED !== undefined);
  expect(gates).toHaveLength(1);
  const gate = gates[0]!;
  expect(merge).toBeGreaterThan(0);
  expect(download?.if).toContain("!cancelled()");

  expect(upload).toBeGreaterThan(merge);
  expect(steps.indexOf(gate)).toBeGreaterThan(upload);
  const merges = steps.filter((step) => step.run?.includes("--reporter=json"));
  expect(merges).toHaveLength(2);
  for (const step of merges) {
    expect(step.run).toContain(
      "--reporter=./scripts/ci/test-timing-reporter.mjs",
    );
    expect(step.if).toContain("!cancelled()");
  }
  expect(steps[upload]?.with?.path).toContain("test-timings.json");
  expect(steps[upload]?.with).toMatchObject({ "include-hidden-files": true });
  const summary = steps.find(isTestReport);
  expect(summary?.["continue-on-error"] ?? false).toBe(false);
  expect(gate["continue-on-error"] ?? false).toBe(false);
  for (const [success, cancelled] of [
    [true, false],
    [false, false],
    [false, true],
  ] as const) {
    expect(
      stepConditionValue(gate.if, {
        success: () => success,
        cancelled: () => cancelled,
        always: () => true,
      }),
    ).toBe(!cancelled);
  }
  await expectShardResults(
    z.string().parse(gate.run),
    { ...env, ...gate.env },
    { ...env, ...summary?.env },
  );
});

const needsValue = (
  expression: string | undefined,
  needs: Record<string, unknown>,
) =>
  expression?.startsWith("${{")
    ? String(conditionValue(expression, { needs }))
    : expression;

async function expectShardResults(
  command: string,
  gate: Record<string, string>,
  report: Record<string, string>,
) {
  const results = ["success", "failure", "cancelled", "skipped", ""];
  for (const [tier, test_mode, test_shard_job, requireSource] of [
    ["fast", "full", "test-shard-broad", true],
    ["fast", "full", "test-shard", true],
    ["fast", "selected", "test-shard", false],
    ["full", "full", "test-shard", false],
  ] as const) {
    for (const shard of results) {
      for (const source of requireSource ? results : ["skipped"]) {
        const needs = {
          changes: {
            outputs: { code: "true", tier, test_mode, test_shard_job },
          },
          build: { result: "success" },
          "test-source": { result: source },
          "test-shard": { result: "skipped" },
          "test-shard-broad": { result: "skipped" },
          [test_shard_job]: { result: shard },
        };
        const scenario = `${tier}/${test_mode} ${test_shard_job}=${shard} source=${source}`;
        expect(needsValue(report.SOURCE_REQUIRED, needs), scenario).toBe(
          String(requireSource),
        );
        expect(needsValue(report.SHARD_RESULT, needs), scenario).toBe(shard);
        expect(needsValue(report.SOURCE_RESULT, needs), scenario).toBe(source);
        const check = execute("bash", ["-c", command], {
          env: {
            CODE_REQUIRED: needsValue(gate.CODE_REQUIRED, needs),
            SHARD_RESULT: needsValue(gate.SHARD_RESULT, needs),
            SOURCE_REQUIRED: needsValue(gate.SOURCE_REQUIRED, needs),
            SOURCE_RESULT: needsValue(gate.SOURCE_RESULT, needs),
          },
        });
        const annotations = [];
        if (shard !== "success")
          annotations.push(
            `::error::Selected portable test shards ended with ${shard || "missing"}.\n`,
          );
        if (requireSource && source !== "success")
          annotations.push(
            `::error::Required source tests ended with ${source || "missing"}.\n`,
          );
        if (annotations.length === 0) {
          await expect(check, scenario).resolves.toMatchObject({
            stdout: "",
            stderr: "",
          });
        } else {
          await expect(check, scenario).rejects.toMatchObject({
            code: 1,
            stdout: annotations.join(""),
            stderr: "",
          });
        }
      }
    }
  }
  await expect(
    execute("bash", ["-c", command], {
      env: {
        CODE_REQUIRED: needsValue(gate.CODE_REQUIRED, {
          changes: { outputs: { code: "false" } },
        }),
        SHARD_RESULT: "skipped",
      },
    }),
  ).resolves.toMatchObject({ stdout: "", stderr: "" });
}

it("applies default success to step conditions without changing environment values", () => {
  const failed = {
    success: () => false,
    cancelled: () => false,
    failure: () => true,
    always: () => true,
  };
  expect(conditionValue("true", failed)).toBe(true);
  expect(stepConditionValue("true", failed)).toBe(false);
  expect(stepConditionValue("${{ true }}", failed)).toBe(false);
  expect(stepConditionValue("'success()' == 'success()'", failed)).toBe(false);
  expect(stepConditionValue("!cancelled()", failed)).toBe(true);
  expect(stepConditionValue("failure()", failed)).toBe(true);
  expect(stepConditionValue("always()", failed)).toBe(true);
  expect(stepConditionValue("true", { success: () => true })).toBe(true);
});

it("limits the portable checkout to install, report and test inventory inputs", async () => {
  const { steps } = (await workflow()).test;
  const install = steps.find((step) => step.run === "npm ci");
  expect(install?.env).toMatchObject({
    npm_config_ignore_scripts: "true",
    UV_THREADPOOL_SIZE: "1",
  });
  expect(install).not.toHaveProperty("env.npm_config_audit");
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  )?.with;
  expect(checkout?.["sparse-checkout-cone-mode"] ?? true).toBe(true);
  const paths = z.string().parse(checkout?.["sparse-checkout"]);
  expect(paths.trim().split("\n").sort()).toEqual([
    ".github",
    "scripts",
    "src",
    "tests",
  ]);
});

it("collects either fast test group while keeping full reports tied to full shards", async () => {
  const steps = (await workflow()).test.steps;
  const inputs = steps[0];
  expect(inputs?.name).toBe("Require portable test inputs");
  const download = steps.find(
    (step) => step.with?.pattern === "vitest-report-*",
  );
  const fast = steps.find(
    (step) => step.name === "Merge fast-suite JUnit and timing reports",
  );
  const full = steps.find(
    (step) => step.name === "Merge coverage, JUnit, and timing reports",
  );
  expect(fast?.run).toContain(
    "node node_modules/vitest/vitest.mjs --merge-reports",
  );
  expect(full?.run).toContain(
    "node --run test:ci:merge -- --coverage.reportsDirectory=coverage",
  );
  for (const tier of ["fast", "full"]) {
    for (const shard of ["success", "failure", "cancelled", "skipped", ""]) {
      for (const source of ["success", "failure", "cancelled", "skipped", ""]) {
        for (const [code, canceled] of [
          ["true", false],
          ["true", true],
          ["false", false],
          ["false", true],
        ] as const) {
          const needs = {
            changes: { outputs: { code, tier } },
            "test-source": { result: source },
          };
          const builtAvailable = ["success", "failure"].includes(shard);
          const sourceAvailable = ["success", "failure"].includes(source);
          const enabled = code === "true" && !canceled;
          const available =
            builtAvailable || (tier === "fast" && sourceAvailable);
          const expected = enabled
            ? {
                download: available,
                fast: tier === "fast" && available,
                full: tier === "full" && builtAvailable,
              }
            : { download: false, fast: false, full: false };
          const context = {
            needs,
            env: { SHARD_RESULT: shard },
            cancelled: () => canceled,
          };
          const hasReports = conditionValue(
            inputs?.env?.REPORTS_EXPECTED,
            context,
          );
          expect(hasReports).toBe(code === "true" && available);
          const reportContext = {
            ...context,
            success: () => hasReports,
          };
          expect(stepConditionValue(download?.if, reportContext)).toBe(
            expected.download,
          );
          expect(stepConditionValue(fast?.if, reportContext)).toBe(
            expected.fast,
          );
          expect(stepConditionValue(full?.if, reportContext)).toBe(
            expected.full,
          );
        }
      }
    }
  }
});

it("skips report downloads and merges when portable report setup fails", async () => {
  const steps = (await workflow()).test.steps;
  const reports = steps.filter(
    (step) =>
      step.with?.pattern === "vitest-report-*" ||
      step.run?.includes("--merge-reports") ||
      step.run?.includes("test:ci:merge"),
  );
  expect(reports).toHaveLength(3);
  for (const tier of ["fast", "full"]) {
    for (const step of reports) {
      expect(
        stepConditionValue(step.if, {
          needs: { changes: { outputs: { tier } } },
          success: () => false,
          cancelled: () => false,
          steps: { inputs: { outcome: "success" } },
        }),
      ).toBe(false);
    }
  }
});

it("uploads reports from failed tests when the test command ran", async () => {
  const jobs = await workflow();
  for (const [job, names] of [
    ["test-source", ["source"]],
    ["test-shard", ["full", "built", "selected"]],
  ] as const) {
    const upload = jobs[job].steps.find((step) =>
      String(step.with?.name).startsWith("vitest-report-"),
    );
    for (const failed of [undefined, ...names]) {
      expect(
        stepConditionValue(upload?.if, {
          success: () => false,
          cancelled: () => false,
          steps: Object.fromEntries(
            names.map((name) => [
              name,
              { outcome: name === failed ? "failure" : "skipped" },
            ]),
          ),
        }),
      ).toBe(failed !== undefined);
    }
  }
});

it("fails before setup when classification fails or no portable test group ran", async () => {
  const [inputs] = (await workflow()).test.steps;
  if (!inputs?.run) throw new Error("Missing portable test input check");
  for (const [classification, reportsExpected, passes] of [
    ["success", "true", true],
    ["success", "false", false],
    ["failure", "true", false],
  ] as const) {
    const check = execute("bash", ["-c", inputs.run], {
      env: {
        CHANGES_RESULT: classification,
        REPORTS_EXPECTED: reportsExpected,
      },
    });
    if (passes) await expect(check).resolves.toMatchObject({ stderr: "" });
    else await expect(check).rejects.toMatchObject({ code: 1 });
  }
});

it("requires portable report validation even when the timing report is missing", async () => {
  const summary = (await workflow()).test.steps.find(isTestReport);
  for (const outcome of ["success", "failure"]) {
    for (const timingReportExists of [false, true]) {
      for (const canceled of [false, true]) {
        expect(
          stepConditionValue(summary?.if, {
            success: () => outcome === "success",
            steps: { report_blobs: { outcome } },
            cancelled: () => canceled,
            hashFiles: () => (timingReportExists ? "timing-report" : ""),
          }),
        ).toBe(outcome === "success" && !canceled);
      }
    }
  }
});

it("shares the report ZIP level across source, shard and merged uploads", async () => {
  const jobs = await workflow();
  const source = jobs["test-source"].steps.find(
    (step) => step.with?.name === "vitest-report-source",
  );
  const shard = jobs["test-shard"].steps.find((step) =>
    String(step.with?.name).startsWith("vitest-report-built-"),
  );
  const results = jobs.test.steps.find(
    (step) => step.with?.name === "test-results",
  );
  const level = z.string().parse(results?.with?.["compression-level"]);
  expect(source?.with?.["compression-level"]).toBe(level);
  expect(shard?.with?.["compression-level"]).toBe(level);
  for (const [tier, test_mode, expected] of [
    ["fast", "selected", 6],
    ["fast", "full", 5],
    ["full", "full", 4],
  ] as const) {
    expect(
      conditionValue(level, {
        needs: { changes: { outputs: { tier, test_mode } } },
      }),
    ).toBe(expected);
  }
});

it("keeps diagnostics available after a failed merge when results exist", async () => {
  const { steps } = (await workflow()).test;
  const diagnosis = steps.find((step) => step.with?.name === "test-results");
  expect(diagnosis?.with?.overwrite).toBe(true);
  for (const [outcome, code, hasResults, expected] of [
    ["success", "true", true, true],
    ["failure", "true", true, true],
    ["cancelled", "true", true, false],
    ["success", "false", true, false],
    ["failure", "true", false, false],
    ["success", "true", false, false],
  ] as const) {
    expect(
      stepConditionValue(diagnosis?.if, {
        needs: { changes: { outputs: { code } } },
        success: () => outcome === "success",
        failure: () => outcome === "failure",
        cancelled: () => outcome === "cancelled",
        hashFiles: (path: string) =>
          hasResults && path === "test-results.json" ? "hash" : "",
      }),
      `${outcome}, code=${code}, hasResults=${hasResults}`,
    ).toBe(expected);
  }
});

it("publishes timing history only for complete runs on the default branch", async () => {
  const { test } = await workflow();
  const uploads = test.steps.filter(
    (step) =>
      step.with?.name === "test-timings-${{ needs.changes.outputs.tier }}",
  );
  expect(uploads).toHaveLength(1);
  const history = uploads[0]!;
  expect(history.uses).toMatch(/^actions\/upload-artifact@/u);
  expect(history.with).toMatchObject({
    overwrite: true,
    path: ".cache/ci-test-history/test-results.json",
    "include-hidden-files": true,
    "if-no-files-found": "error",
  });
  const report = test.steps.findIndex(isTestReport);
  expect(report).toBeGreaterThanOrEqual(0);
  expect(test.steps.indexOf(history)).toBeGreaterThan(report);

  for (const [event_name, default_branch, ref, trusted] of [
    ["push", "main", "refs/heads/main", true],
    ["schedule", "stable", "refs/heads/stable", true],
    ["workflow_dispatch", "stable", "refs/heads/stable", true],
    ["workflow_dispatch", "stable", "refs/heads/feature", false],
    ["push", "stable", "refs/heads/main", false],
    ["push", "stable", "refs/tags/stable", false],
    ["pull_request", "main", "refs/heads/main", false],
    ["pull_request_target", "main", "refs/heads/main", false],
    ["workflow_call", "main", "refs/heads/main", false],
  ] as const) {
    const github = {
      event_name,
      ref,
      event: { repository: { default_branch } },
    };
    const publishes = (
      tier: string,
      {
        source = tier === "fast" ? "success" : "skipped",
        shard = "success",
        code = "true",
        success = true,
      } = {},
    ) =>
      stepConditionValue(history.if, {
        github,
        success: () => success,
        needs: {
          changes: { outputs: { tier, code } },
          "test-source": { result: source },
        },
        env: { SHARD_RESULT: shard, ...history.env },
        format: (pattern: string, value: string) =>
          pattern.replace("{0}", value),
      });
    const scenario = `${event_name} ${ref} (default ${default_branch})`;
    for (const tier of ["fast", "full"]) {
      expect(publishes(tier), `${scenario} ${tier}`).toBe(trusted);
      for (const change of [
        { success: false },
        { code: "false" },
        { shard: "failure" },
        { shard: "skipped" },
      ]) {
        expect(
          publishes(tier, change),
          `${scenario} ${tier} ${JSON.stringify(change)}`,
        ).toBe(false);
      }
    }
    for (const source of ["failure", "skipped"])
      expect(publishes("fast", { source }), scenario).toBe(false);
    for (const tier of ["warm", "reused"])
      expect(publishes(tier), scenario).toBe(false);
  }
});

it("downloads trusted reports into distinct paths and carries them to test shards", async () => {
  const buildSteps = (await workflow()).build.steps;
  const lookup = buildSteps.find((step) =>
    step.run?.includes("test-history.mjs"),
  );
  expect(lookup?.env).toMatchObject({
    CI_REPOSITORY: "${{ github.repository }}",
    CI_REPOSITORY_ID: "${{ github.repository_id }}",
    CI_DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
    CI_TIMING_TIER: "${{ needs.changes.outputs.tier }}",
    CI_TEST_MODE: "${{ needs.changes.outputs.test_mode }}",
  });
  const downloads = buildSteps.filter(
    (step) => step.with?.name === "${{ steps.history.outputs.artifact-name }}",
  );
  expect(downloads).toHaveLength(3);
  for (const [index, download] of downloads.entries()) {
    const directory =
      index === 0
        ? ".cache/ci-test-history"
        : `.cache/ci-test-history/previous-${index + 1}`;
    expect(download.if).toBe(
      `fromJSON(steps.history.outputs.run-ids || '[]')[${index}] != null`,
    );
    expect(download.with?.["run-id"]).toBe(
      `\${{ fromJSON(steps.history.outputs.run-ids)[${index}] }}`,
    );
    expect(download.with?.path).toBe(directory);
  }
  const runtime = buildSteps.find(
    (step) => step.with?.name === "rea-test-runtime",
  );
  expect(runtime?.with?.path).toContain(
    ".cache/ci-test-history/test-results.json",
  );
  expect(runtime?.with?.path).toContain(
    ".cache/ci-test-history/previous-*/test-results.json",
  );
});

it("rejects successful shard reports with missing or duplicate portable files", async () => {
  const root = await createTestTempDirectory("rea-ci-report-inventory-");
  await workflowGit(root, ["init"]);
  await mkdir(join(root, "tests"));
  for (const name of ["first", "second"])
    await writeFile(join(root, `tests/${name}.test.ts`), "// fixture\n");
  await workflowGit(root, ["add", "tests"]);
  const run = async (names: readonly string[]) => {
    await writeTimingReport(root, {
      version: 1,
      success: true,
      files: names.map((name) => ({ name, durationMs: 1, state: "passed" })),
    });
    return executeTimingReport(root, {
      CI_VERIFY_TEST_INVENTORY: "true",
    });
  };
  await expect(
    run(["tests/first.test.ts", "tests/second.test.ts"]),
  ).resolves.toMatchObject({ stderr: "" });
  for (const names of [
    ["tests/first.test.ts"],
    ["tests/first.test.ts", "tests/second.test.ts", "tests/unplanned.test.ts"],
    ["tests/first.test.ts", "tests/first.test.ts", "tests/second.test.ts"],
  ]) {
    await expect(run(names)).rejects.toMatchObject({
      stderr: expect.stringContaining("Incomplete portable test inventory"),
    });
    await expectNoTimingHistory(root);
  }
  await run(["tests/first.test.ts", "tests/second.test.ts"]);
  await rm(join(root, "test-timings.json"));
  await expect(
    executeTimingReport(root, { CI_VERIFY_TEST_INVENTORY: "true" }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("ENOENT"),
  });
  await expectNoTimingHistory(root);

  const empty = await createTestTempDirectory("rea-ci-report-empty-");
  await workflowGit(empty, ["init"]);
  await writeTimingReport(empty, { version: 1, success: true, files: [] });
  await expect(
    executeTimingReport(empty, { CI_VERIFY_TEST_INVENTORY: "true" }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("No portable test modules were reported"),
  });
});

it("reports skipped modules without treating an entirely skipped suite as successful", async () => {
  const root = await createTestTempDirectory("rea-ci-report-skips-");
  await workflowGit(root, ["init"]);
  await mkdir(join(root, "tests"));
  for (const name of ["required", "platform"])
    await writeFile(join(root, `tests/${name}.test.ts`), "// fixture\n");
  await workflowGit(root, ["add", "tests"]);
  const run = async (requiredState: string | undefined) => {
    await writeTimingReport(root, {
      version: 1,
      success: true,
      files: [
        {
          name: "tests/required.test.ts",
          durationMs: 1,
          state: requiredState,
        },
        { name: "tests/platform.test.ts", durationMs: 1, state: "skipped" },
      ],
    });
    return executeTimingReport(root, { CI_VERIFY_TEST_INVENTORY: "true" });
  };

  const mixed = await run("passed");
  expect(mixed.summary).toContain("Skipped test modules: 1");
  expect(mixed.summary).toContain("- tests/platform.test.ts");
  await expect(run(undefined)).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Merged test report does not confirm successful tests",
    ),
  });
  await expectNoTimingHistory(root);
  await expect(run("skipped")).rejects.toMatchObject({
    stderr: expect.stringContaining("Every portable test module was skipped"),
  });
  await expectNoTimingHistory(root);
});

async function inventoryReport(root: string) {
  const env = (await workflow()).test.steps.find(isTestReport)?.env;
  if (!env) throw new Error("Missing portable test report environment");
  return (
    selection: string,
    { apple = "false", appleGate = "", windows = "false" } = {},
  ) => {
    const needs = {
      changes: {
        outputs: { test_selection: selection, apple },
      },
      build: {
        outputs: { apple_test_gate: appleGate, windows_curated: windows },
      },
    };
    return executeTimingReport(root, {
      CI_VERIFY_TEST_INVENTORY: needsValue(env.CI_VERIFY_TEST_INVENTORY, needs),
      CI_TEST_SELECTION: needsValue(env.CI_TEST_SELECTION, needs),
      CI_APPLE_SELECTED: needsValue(env.CI_APPLE_SELECTED, needs),
      CI_WINDOWS_SELECTED: needsValue(env.CI_WINDOWS_SELECTED, needs),
    });
  };
}

it("accepts an entirely skipped selection only when the macOS lane runs every module", async () => {
  const root = await createTestTempDirectory("rea-ci-report-macos-only-");
  await workflowGit(root, ["init"]);
  await mkdir(join(root, "tests"));
  await writeFile(
    join(root, "tests/macos.test.ts"),
    'describe.skipIf(process.platform !== "darwin")("macOS", () => {});\n',
  );
  await writeFile(join(root, "tests/portable.test.ts"), "// fixture\n");
  await workflowGit(root, ["add", "tests"]);
  const report = await inventoryReport(root);
  const run = async (
    names: readonly string[],
    apple: string,
    appleGate: string,
  ) => {
    await writeTimingReport(root, {
      version: 1,
      success: true,
      files: names.map((name) => ({ name, durationMs: 1, state: "skipped" })),
    });
    return report(
      JSON.stringify({
        version: 3,
        mode: "selected",
        reason: "Affected tests: 1 changed",
        files: names,
        shards: 1,
      }),
      { apple, appleGate },
    );
  };

  for (const gate of ["", "true"]) {
    const covered = await run(["tests/macos.test.ts"], "true", gate);
    expect(covered.summary).toContain(
      "Every selected module is gated to macOS; the selected macOS lane runs them.",
    );
  }
  for (const [names, apple, gate] of [
    [["tests/macos.test.ts"], "false", ""],
    [["tests/macos.test.ts"], "true", "false"],
    [["tests/macos.test.ts", "tests/portable.test.ts"], "true", "true"],
  ] as const)
    await expect(run(names, apple, gate)).rejects.toMatchObject({
      stderr: expect.stringContaining("Every portable test module was skipped"),
    });
});

it("requires Windows coverage for Windows-only modules in a mixed selection", async () => {
  const root = await createTestTempDirectory("rea-ci-report-mixed-windows-");
  const portable = "tests/portable.test.ts";
  const windows = "tests/windows.test.ts";
  const windowsConditional = "tests/windows-conditional.test.ts";
  const windowsTable = "tests/windows-table.test.ts";
  const macos = "tests/macos.test.ts";
  const optional = "tests/optional.test.ts";
  const optionalGroup = "tests/optional-group.test.ts";
  const optionalTable = "tests/optional-table.test.ts";
  await mkdir(join(root, "tests"));
  for (const [path, source] of [
    [
      windows,
      'it.skipIf(process.platform !== "win32" || process.arch !== "x64")("runs on Windows x64", () => {});',
    ],
    [
      windowsTable,
      'const empty = [] as const; const windows = ["windows"] as const; const rows = process.platform === "win32" ? windows : empty; it.for(rows)("%s", () => {});',
    ],
    [
      windowsConditional,
      'it.skipIf(process.platform === "win32" ? process.arch !== "x64" : true)("Windows", () => {});',
    ],
    [macos, 'it.runIf(process.platform === "darwin")("Mac only", () => {});'],
    [
      optional,
      'it.runIf(process.platform === "win32" && process.env.OPTIONAL === "true")("optional", () => {});',
    ],
    [
      optionalGroup,
      'describe.runIf(process.env.OPTIONAL)("optional", () => { it.runIf(process.platform === "win32")("Windows", () => {}); });',
    ],
    [
      optionalTable,
      'it.for(process.platform === "win32" ? optionalCases : [])("%s", () => {});',
    ],
  ] as const)
    await writeFile(join(root, path), source);
  const inspect = await inventoryReport(root);
  const plan = async (files: readonly string[]) => {
    await writeTimingReport(root, {
      version: 1,
      success: true,
      files: files.map((name) => ({
        name,
        durationMs: 1,
        state: name === portable ? "passed" : "skipped",
      })),
    });
    return JSON.stringify({
      version: 3,
      mode: "selected",
      reason: "Affected test modules",
      files,
      shards: 1,
    });
  };
  const output = join(root, ".cache/ci-windows-test-files.json");
  const optionalFiles = [macos, optional, optionalGroup, optionalTable];
  const selection = await plan([
    portable,
    windows,
    windowsConditional,
    windowsTable,
    ...optionalFiles,
  ]);
  await expect(inspect(selection)).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Selected Windows tests require a Windows lane",
    ),
  });
  await inspect(selection, { windows: "true" });
  expect(JSON.parse(await readFile(output, "utf8"))).toEqual([
    windows,
    windowsConditional,
    windowsTable,
  ]);
  await inspect(await plan([portable, ...optionalFiles]));
  await expect(readFile(output, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("requires Windows coverage for Windows-only modules inside an unconditional suite", async () => {
  const root = await createTestTempDirectory("rea-ci-report-nested-windows-");
  const portable = "tests/portable.test.ts";
  const windows = "tests/windows-suite.test.ts";
  const consequent = "tests/windows-consequent.test.ts";
  const alternate = "tests/windows-alternate.test.ts";
  const shortCircuit = "tests/windows-short-circuit.test.ts";
  const windowsEach = "tests/windows-each.test.ts";
  const windowsFor = "tests/windows-for.test.ts";
  const windowsNamed = "tests/windows-named-table.test.ts";
  const optionalTables = [
    "tests/windows-empty-table.test.ts",
    "tests/windows-unknown-table.test.ts",
    "tests/windows-emptied-table.test.ts",
  ] as const;
  const windowsFiles = [
    windows,
    consequent,
    alternate,
    shortCircuit,
    windowsEach,
    windowsFor,
    windowsNamed,
  ];
  const optional = "tests/optional-suite.test.ts";
  const conditional = "tests/conditional-registration.test.ts";
  const disabled = "tests/disabled-by-option.test.ts";
  const todo = "tests/todo-by-option.test.ts";
  await mkdir(join(root, "tests"));
  await writeFile(
    join(root, windows),
    [
      'describe("Windows host", () => {',
      '  suite("nested Windows tests", { timeout: 1500, skip: false }, () => {',
      '    it.skipIf(process.platform !== "win32" || process.arch !== "x64")("runs on Windows x64", () => {});',
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  const windowsTest =
    'it.runIf(process.platform === "win32")("Windows", () => {});';
  for (const [file, registration] of [
    [consequent, 'if (process.platform === "win32") { ' + windowsTest + " }"],
    [
      alternate,
      'if (process.platform !== "win32") {} else { ' + windowsTest + " }",
    ],
    [shortCircuit, 'process.platform === "win32" && ' + windowsTest],
  ] as const)
    await writeFile(
      join(root, file),
      'describe("Windows", () => { ' + registration + " });",
    );
  for (const [file, suite] of [
    [windowsEach, 'describe.each(["attached", "headless"] as const)'],
    [
      windowsFor,
      'suite.for((process.platform === "win32" ? ["attached"] : ["portable"]) as readonly string[])',
    ],
    [
      optionalTables[0],
      'describe.each(process.platform === "win32" ? [] : ["optional"])',
    ],
    [optionalTables[1], 'suite.for(process.env.OPTIONAL ? ["attached"] : [])'],
    [
      windowsNamed,
      'const cases = ["attached"] as const; const alias = cases; describe.each(alias)',
    ],
    [
      optionalTables[2],
      'const cases = ["attached"]; cases.length = 0; describe.each(cases)',
    ],
  ] as const)
    await writeFile(
      join(root, file),
      suite + '("Windows %s", () => { ' + windowsTest + " });",
    );
  await writeFile(
    join(root, optional),
    [
      'describe.runIf(process.env.OPTIONAL)("optional", () => {',
      '  it.runIf(process.platform === "win32")("optional Windows", () => {});',
      "});",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(root, conditional),
    [
      'describe("conditional registration", () => {',
      '  if (process.env.OPTIONAL) it.runIf(process.platform === "win32")("if branch", () => {});',
      '  process.env.OPTIONAL && it.runIf(process.platform === "win32")("logical branch", () => {});',
      "});",
      "",
    ].join("\n"),
  );
  for (const [file, option] of [
    [disabled, "skip"],
    [todo, "todo"],
  ] as const) {
    await writeFile(
      join(root, file),
      `describe("disabled", { ${option}: true }, () => { it.runIf(process.platform === "win32")("disabled", () => {}); });`,
    );
  }
  const selection = JSON.stringify({
    version: 3,
    mode: "selected",
    reason: "Affected tests: 1 changed",
    files: [
      portable,
      ...windowsFiles,
      optional,
      conditional,
      disabled,
      todo,
      ...optionalTables,
    ],
    shards: 1,
  });
  await writeTimingReport(root, {
    version: 1,
    success: true,
    files: [
      { name: portable, durationMs: 1, state: "passed" },
      ...windowsFiles.map((name) => ({
        name,
        durationMs: 1,
        state: "skipped" as const,
      })),
      { name: optional, durationMs: 1, state: "skipped" },
      { name: conditional, durationMs: 1, state: "skipped" },
      { name: disabled, durationMs: 1, state: "skipped" },
      { name: todo, durationMs: 1, state: "skipped" },
      ...optionalTables.map((name) => ({
        name,
        durationMs: 1,
        state: "skipped" as const,
      })),
    ],
  });
  const inspect = await inventoryReport(root);
  await expect(inspect(selection)).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Selected Windows tests require a Windows lane",
    ),
  });
  await inspect(selection, { windows: "true" });
  expect(
    JSON.parse(
      await readFile(join(root, ".cache/ci-windows-test-files.json"), "utf8"),
    ),
  ).toEqual(windowsFiles);
});

it("requires Windows execution evidence for an entirely skipped portable PR selection", async () => {
  const root = await createTestTempDirectory("rea-ci-report-windows-only-");
  const file = "tests/launcher.test.ts";
  const selection = JSON.stringify({
    version: 3,
    mode: "selected",
    reason: "Affected tests: 1 changed",
    files: [file],
    shards: 1,
  });
  const output = join(root, ".cache/ci-windows-test-files.json");
  await mkdir(join(root, "tests"));
  await writeFile(
    join(root, file),
    'describe.runIf(process.platform === "win32")("fixture", () => {});\n',
  );
  await writeTimingReport(root, {
    version: 1,
    success: true,
    files: [{ name: file, durationMs: 1, state: "skipped" }],
  });
  const inspect = await inventoryReport(root);
  await expect(inspect(selection)).rejects.toMatchObject({
    stderr: expect.stringContaining("Every portable test module was skipped"),
  });
  const reported = await inspect(selection, { windows: "true" });
  expect(reported.summary).toContain("verify Windows execution");
  const pending = await readFile(output, "utf8");
  expect(JSON.parse(pending)).toEqual([file]);

  const required = new URL("../../../scripts/ci/required.mjs", import.meta.url);
  const flags = await scopeFlags();
  const successful = { result: "success" };
  const jobs = {
    changes: {
      ...successful,
      outputs: {
        ...Object.fromEntries(flags.map((flag) => [flag, "false"])),
        code: "true",
        package: "true",
        tier: "fast",
        test_mode: "selected",
      },
    },
    build: { ...successful, outputs: { windows_curated: "true" } },
    static: successful,
    "test-shard": successful,
    test: { ...successful, outputs: { windows_test_files: pending } },
    "windows-curated": successful,
  };
  const verify = (packageLane = "true", windowsCurated = "true") =>
    execute(process.execPath, [fileURLToPath(required)], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        CI_QUALIFICATION_DIRECTORY: "",
        CI_JOBS: JSON.stringify({
          ...jobs,
          changes: {
            ...jobs.changes,
            outputs: { ...jobs.changes.outputs, package: packageLane },
          },
          build: {
            ...jobs.build,
            outputs: { windows_curated: windowsCurated },
          },
        }),
      },
    });
  const directory = join(root, ".cache/ci-windows-test-report");
  const report = join(directory, "test-timings.json");
  await mkdir(directory, { recursive: true });
  await expect(verify()).rejects.toMatchObject({
    stderr: expect.stringContaining("ENOENT"),
  });
  const windowsRoot = "D:\\a\\rea\\rea";
  for (const conflict of [
    { reason: "interrupted" },
    { unhandledErrors: 1 },
    {
      files: [
        { name: file, state: "passed" },
        { name: file, state: "failed" },
      ],
    },
  ]) {
    await writeFile(
      report,
      JSON.stringify({
        version: 1,
        success: true,
        root: windowsRoot,
        files: [{ name: file, state: "passed" }],
        ...conflict,
      }),
    );
    await expect(verify()).rejects.toMatchObject({
      stderr: expect.stringContaining("Invalid Windows test coverage report"),
    });
  }
  for (const alias of [file, file.toUpperCase()]) {
    await writeFile(
      report,
      JSON.stringify({
        version: 1,
        success: true,
        root: windowsRoot,
        files: [
          { name: alias, state: "skipped" },
          { name: windowsRoot + "\\tests\\launcher.test.ts", state: "passed" },
        ],
      }),
    );
    await expect(verify()).rejects.toMatchObject({
      stderr: expect.stringContaining("Duplicate Windows test coverage"),
    });
  }
  for (const state of ["skipped", "passed"]) {
    await writeFile(
      report,
      JSON.stringify({
        version: 1,
        success: true,
        root: windowsRoot,
        files: [{ name: windowsRoot + "\\tests\\launcher.test.ts", state }],
      }),
    );
    if (state === "passed")
      await expect(verify()).resolves.toMatchObject({
        stdout: expect.stringContaining("Every selected CI lane passed"),
      });
    else
      await expect(verify()).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "Selected tests did not pass on Windows",
        ),
      });
  }
  await expect(verify("false", "false")).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Windows test coverage requires a successful selected lane",
    ),
  });
  await expect(verify("false")).resolves.toMatchObject({
    stdout: expect.stringContaining("Every selected CI lane passed"),
  });
  await expectNoTimingHistory(root);
});

it("selects the Python producer job from the CI tier and scope outputs", async () => {
  const jobs = await workflow();
  for (const [name, command] of [
    ["python", "npm run test:python"],
    ["static-deep", "npm run check:ci:deep:job"],
  ] as const) {
    const job = jobs[name];
    expect([job.needs].flat(), name).toContain("changes");
    const runs = job.steps.filter((step) => step.run === command);
    expect(runs, name).toHaveLength(1);
    const producer = runs[0]!;
    expect(producer["continue-on-error"] ?? false).toBe(false);

    for (const [tier, code, python, owner] of [
      ["fast", "true", "true", "python"],
      ["fast", "true", "false", null],
      ["fast", "false", "false", null],
      ["full", "true", "true", "static-deep"],
      ["full", "false", "false", null],
      ["warm", "true", "false", null],
      ["reused", "false", "false", null],
      ["fast", "false", "true", "python"],
      ["full", "false", "true", null],
      ["full", "true", "false", "static-deep"],
      ["warm", "true", "true", null],
      ["reused", "true", "true", null],
    ] as const) {
      const needs = { changes: { outputs: { tier, code, python } } };
      const scenario = `${name} on ${tier} with code=${code}, python=${python}`;
      expect(conditionValue(job.if, { needs }), scenario).toBe(name === owner);
      if (name !== owner) continue;
      for (const success of [true, false]) {
        const context = { needs, success: () => success, always: () => true };
        expect(
          stepConditionValue(producer.if ?? "true", context),
          scenario,
        ).toBe(success);
      }
    }
  }
});

const readPackageScripts = async () =>
  z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(
        await readFile(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ),
    ).scripts;

it("keeps CI scripts launched by node --run free of npm lifecycle hooks", async () => {
  const scripts = await readPackageScripts();
  for (const command of [
    "lint:comments",
    "test:ci:merge",
    "test:ci:shard:run",
    "test:fast",
    "verify:package",
  ]) {
    expect(scripts[command]).toBeTruthy();
    expect(scripts[`pre${command}`]).toBeUndefined();
    expect(scripts[`post${command}`]).toBeUndefined();
  }
});

it("runs the dependency checker directly before build and check commands", async () => {
  const scripts = await readPackageScripts();
  expect(scripts["deps:check"]).toBe(
    "node scripts/check-dependency-install.mjs",
  );
  for (const command of [
    "build",
    "check",
    "check:fast",
    "check:changed",
    "check:test",
    "check:pr",
    "check:ci",
    "check:ci:fast",
    "check:ci:deep:job",
  ])
    expect(scripts[`pre${command}`], command).toBe(scripts["deps:check"]);
});

it("runs the existing onboarding and Python producer guards from their selected CI owners", async () => {
  const jobs = await workflow();
  const scripts = await readPackageScripts();
  expect(
    jobs.docs.steps.some((step) => step.run === "npm run docs:check"),
  ).toBe(true);
  expect(scripts["docs:check"]).toContain(
    "tests/conformance/readmeConsistency.test.ts",
  );
  expect(
    jobs.static.steps.some((step) => step.run === "npm run test:python"),
  ).toBe(false);
  expect(
    jobs.static.steps.some((step) => step.run === "npm run check:ci:fast"),
  ).toBe(true);
  expect(scripts["check:ci:deep"]).toBe(
    "npm run verify:architecture-guards && npm run check:ci:deep:job",
  );
  expect(scripts["check:ci:deep:job"]).not.toContain("architecture-guards");
  expect(scripts["check:ci:deep:job"]).toContain("npm run test:python");
  expect(scripts["check:ci:fast"]).toBe(
    "node scripts/run-exclusive.mjs artifacts npm run check:ci:fast:tasks",
  );
  expect(scripts["check:ci:fast:tasks"]).toBe(
    "node scripts/run-turbo.mjs run typecheck lint format:check",
  );
  expect(scripts["test:python"]).toBe("python3 scripts/run-python-tests.py");
  const downloadCache = jobs.python.steps.findIndex(
    (step) => step.uses === "./.github/actions/npm-cache",
  );
  const install = jobs.python.steps.findIndex((step) => step.run === "npm ci");
  const prepare = jobs.python.steps.findIndex(
    (step) => step.run === "npm run test:prepare",
  );
  const suite = jobs.python.steps.findIndex(
    (step) => step.run === "npm run test:python",
  );
  const cache = jobs.python.steps.findIndex(
    (step) => step.uses === "./.github/actions/portable-build-cache",
  );
  expect(downloadCache).toBeGreaterThanOrEqual(0);
  expect(install).toBeGreaterThan(downloadCache);
  expect(cache).toBeGreaterThan(install);
  expect(prepare).toBeGreaterThan(cache);
  expect(suite).toBeGreaterThan(prepare);
});

it("exports portable timing history and removes it on a failed, partial, or invalid rerun", async () => {
  const root = await createTestTempDirectory("rea-ci-report-");
  const summary = join(root, "summary.md");
  const history = timingHistoryPath(root);
  const report = {
    version: 1,
    success: true,
    files: [
      {
        name: join(root, "tests/slow.test.ts"),
        durationMs: 100,
        phases: {
          execution: 20,
          preparation: 20,
          environment: 10,
          imports: 40,
          setup: 10,
        },
      },
      { name: join(root, "tests/fast.test.ts"), durationMs: 10 },
    ],
  };
  const run = async (
    value: unknown,
    shards = "success",
    merge = "success",
    source?: string,
  ) => {
    await writeTimingReport(root, value);
    return executeTimingReport(root, {
      SHARD_RESULT: shards,
      SOURCE_REQUIRED: String(source !== undefined),
      SOURCE_RESULT: source ?? "",
      MERGE_RESULT: merge,
    });
  };
  await run(report);
  const contents = await readFile(history, "utf8");
  expect(contents).not.toContain("phases");
  expect(contents).not.toContain("startTime");
  expect(contents).not.toContain(root);
  expect(
    parseTestDurations(contents, resolve(root, "different-checkout")),
  ).toEqual(
    new Map([
      ["tests/slow.test.ts", 100],
      ["tests/fast.test.ts", 10],
    ]),
  );
  for (const [value, shards, merge] of [
    [{ ...report, success: false }, "failure", "failure"],
    [report, "cancelled", "success"],
    [report, "success", "failure"],
  ] as const) {
    await run(report);
    await run(value, shards, merge);
    await expectNoTimingHistory(root);
    expect(await readFile(summary, "utf8")).toContain("diagnostic only");
  }
  await run(report, "success", "success", "success");
  expect(await readFile(history, "utf8")).toContain('"success":true');
  for (const [shards, source] of [
    ["skipped", "success"],
    ["success", "skipped"],
    ["success", "cancelled"],
    ["success", "failure"],
    ["success", ""],
  ]) {
    await run(report);
    await run(report, shards, "success", source);
    await expectNoTimingHistory(root);
    const text = await readFile(summary, "utf8");
    expect(text).toContain(`Source result: ${source}.`);
    expect(text).toContain("diagnostic only");
    if (shards === "skipped" || source !== "failure")
      expect(text).toContain("Partial test diagnostics");
  }
  await run(report);
  await expect(
    run({
      ...report,
      files: [{ name: "../outside.test.ts", durationMs: 2 }],
    }),
  ).rejects.toMatchObject({ code: 1 });
  await expectNoTimingHistory(root);
  await run(report);
  await expect(
    run({
      ...report,
      files: [{ name: "tests/invalid.test.ts", durationMs: -1 }],
    }),
  ).rejects.toMatchObject({ code: 1 });
  await expectNoTimingHistory(root);
});

it.each([
  {
    label: "unsuccessful report",
    success: false,
    state: "passed",
    unhandledErrors: 0,
  },
  {
    label: "failed module",
    success: true,
    state: "failed",
    unhandledErrors: 0,
  },
  {
    label: "unrecognized module outcome",
    success: true,
    state: "cancelled",
    unhandledErrors: 0,
  },
  {
    label: "queued module",
    success: true,
    state: "queued",
    unhandledErrors: 0,
  },
  {
    label: "pending module",
    success: true,
    state: "pending",
    unhandledErrors: 0,
  },
  {
    label: "interrupted test run",
    success: true,
    state: "passed",
    reason: "interrupted",
    unhandledErrors: 0,
  },
  {
    label: "unhandled error",
    success: true,
    state: "passed",
    unhandledErrors: 1,
  },
])(
  "refuses a successful merge with $label and leaves diagnostics",
  async ({ success, state, reason, unhandledErrors }) => {
    const root = await createTestTempDirectory("rea-ci-conflicting-report-");
    await writeTimingReport(root, {
      version: 1,
      success,
      reason,
      unhandledErrors,
      files: [{ name: "tests/sample.test.ts", durationMs: 1, state }],
    });
    await expect(executeTimingReport(root)).rejects.toMatchObject({ code: 1 });
    const summary = await readFile(join(root, "summary.md"), "utf8");
    expect(summary).toContain("## Merged test diagnostics");
    expect(summary).toContain("| tests/sample.test.ts | 1 |");
    expect(summary).toContain("diagnostic only");
    await expectNoTimingHistory(root);
  },
);

it("renders test paths with line breaks on one summary line", async () => {
  const root = await createTestTempDirectory("rea-ci-multiline-report-");
  const name = "tests/skipped |\r\n## Injected heading.test.ts";
  await writeTimingReport(root, {
    version: 1,
    success: true,
    unhandledErrors: 0,
    files: [
      { name: "tests/sample.test.ts", durationMs: 5, state: "passed" },
      { name, durationMs: 7, state: "skipped" },
    ],
  });
  const { summary } = await executeTimingReport(root);
  expect(summary.split("\n")).not.toContain("## Injected heading.test.ts");
  expect(summary).toContain("- tests/skipped \\| ## Injected heading.test.ts");
  expect(summary).toContain(
    "| tests/skipped \\| ## Injected heading.test.ts | 7 |",
  );
});

it("renders selection reasons with line breaks on one summary line", async () => {
  const root = await createTestTempDirectory("rea-ci-multiline-selection-");
  await writeTimingReport(root, {
    version: 1,
    success: true,
    unhandledErrors: 0,
    files: [{ name: "tests/sample.test.ts", durationMs: 5, state: "passed" }],
  });
  const { summary } = await executeTimingReport(root, {
    CI_TEST_SELECTION: JSON.stringify({
      version: 3,
      mode: "full",
      reason:
        "Input is not traced to tests: src/notes\n## Injected heading.txt",
    }),
  });
  expect(summary.split("\n")).not.toContain("## Injected heading.txt.");
  expect(summary).toContain(
    "Portable tests: complete suite. Input is not traced to tests: src/notes ## Injected heading.txt.",
  );
});

const junitReporter = fileURLToPath(
  new URL("../../../scripts/ci/junit-reporter.mjs", import.meta.url),
);

it("preserves Vitest JUnit diagnostics across buffered writes", async () => {
  const root = await createTestTempDirectory("rea-ci-junit-");
  await writeFile(
    join(root, "vitest.config.mjs"),
    `export default { test: {
      globals: true, fsModuleCache: false,
      reporters: [["junit", { outputFile: "reference.xml" }], ${JSON.stringify(junitReporter)}],
      outputFile: { junit: "merged.xml" },
    } };`,
  );
  await writeFile(
    join(root, "report.test.js"),
    `it("plain pass", () => {});
    describe("nested", () => {
      it("child", () => {});
    });
    it("passes <&>", () => {});
    for (const name of ["x'y", 'x"y', "x&y", "x<y", "x>y", "界"]) {
      it(name, () => {});
    }
    it("removes\\u001b[31m color\\u001b[0m", () => {});
    it("logs while passing", () => {
      console.log("passing stdout");
      console.error("passing stderr");
    });
    it("annotates a passing test", async ({ annotate }) => {
      await annotate("passing note <&>", "detail");
    });
    it.skip("skipped", () => {});
    it.skip("skipped <&>", () => {});
    it.skip("skipped 界", () => {});
    it("skips after logging", ({ skip }) => {
      console.log("before skip");
      skip();
    });
    it("failure <&>", () => {
      console.log("界".repeat(70000));
      console.error("captured stderr");
      throw new Error("fixture failure");
    });
    it("reports unhandled errors", async () => {
      Promise.reject(new Error("unhandled fixture rejection"));
      await new Promise(resolve => setImmediate(resolve));
    });`,
  );
  await writeFile(
    join(root, "a&b.test.js"),
    `it("plain name", () => {});
    it("already &amp; <tag> && 'quotes'", () => {});`,
  );
  const vitest = fileURLToPath(
    new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  await expect(
    execute(process.execPath, [vitest, "run"], {
      cwd: root,
      timeout: runningTestDeadline(),
    }),
  ).rejects.toMatchObject({ code: 1 });
  const xml = async (name: string) =>
    (await readFile(join(root, name), "utf8")).replaceAll(
      /(<testsuite [^>]*? timestamp=")[0-9.:TZ-]+"/gu,
      '$1"',
    );
  const reference = await xml("reference.xml");
  for (const diagnostic of [
    "plain pass",
    "nested &gt; child",
    "x&apos;y",
    "x&quot;y",
    "x&amp;y",
    "x&lt;y",
    "x&gt;y",
    "removes color",
    'classname="a&amp;b.test.js"',
    "already &amp;amp; &lt;tag&gt; &amp;&amp; &apos;quotes&apos;",
    "passes &lt;&amp;&gt;",
    "passing stdout",
    "passing stderr",
    "passing note &lt;&amp;&gt;",
    "skipped &lt;&amp;&gt;",
    "skipped 界",
    "before skip",
    "<skipped/>",
    "fixture failure",
    "captured stderr",
    "界".repeat(70000),
    "unhandled fixture rejection",
  ])
    expect(reference).toContain(diagnostic);
  expect(await xml("merged.xml")).toBe(reference);
});

it("keeps JUnit times in decimal seconds at Vitest's rounding boundaries", async () => {
  const { default: Reporter } =
    await import("../../../scripts/ci/junit-reporter.mjs");
  const root = await createTestTempDirectory("rea-ci-junit-time-");
  const durations = [
    0, 0.000001, 0.00099999, 0.001, 1.2345670000001, 1.234567049, 1.23456705,
    1.234567051, 999.99999999, 1000, 1234567.89,
  ];
  const tasks = durations.map((duration, i) => ({
    name: String(i),
    type: "test",
    mode: "run",
    annotations: [],
    benchmarks: [],
    result: { state: "pass", duration },
  }));
  const reporter = new Reporter();
  reporter.onInit({
    config: { root, outputFile: { junit: "times.xml" } },
    logger: { log() {} },
  });
  const task = { type: "suite", filepath: join(root, "times.test.js"), tasks };
  await reporter.onTestRunEnd([{ task }], []);
  const xml = await readFile(join(root, "times.xml"), "utf8");
  const times = Array.from(
    xml.matchAll(/<testcase [^>]* time="([^"]+)"/gu),
    (match) => match[1],
  );
  expect(times).toEqual(
    durations.map((ms) =>
      (ms / 1000).toLocaleString("en-US", {
        useGrouping: false,
        maximumFractionDigits: 10,
      }),
    ),
  );
});

async function expectLocationReuse(
  provider: { mergeReports(reports: string[]): void | Promise<void> },
  pair: string[],
  moved: string,
) {
  const frames = new Set(pair.map((report) => report.split(":")[1]));
  const reads = async (reports: string[]) => {
    const decode = vi.mocked(zstdDecompressSync).mockClear();
    await provider.mergeReports([...reports, moved]);
    return decode.mock.calls.filter(
      ([input]) =>
        Buffer.isBuffer(input) && frames.has(input.toString("base64")),
    ).length;
  };
  const first = await reads(pair);
  expect(first).toBeGreaterThan(0);
  expect(await reads([...pair, ...pair])).toBe(first);
}

function readGroupedShard(report: string, firstLine: number) {
  const [, locations, indexed] = z
    .tuple([z.literal("v20"), z.string(), z.string()])
    .parse(report.split(":"));
  const decode = (value: string) =>
    zstdDecompressSync(Buffer.from(value, "base64")).toString();
  const rawHits = decode(indexed);
  const [digest, order, rows] = z
    .tuple([z.string(), z.array(z.number()), z.array(z.unknown())])
    .parse(JSON.parse(rawHits));
  const names = order.map((id) => ["first.ts", "second.ts"][id]!);
  expect(digest).toBe(hash("sha256", JSON.stringify(names)));
  const counters = Object.fromEntries(names.map((name, i) => [name, rows[i]]));
  const hits = zstdCompressSync(JSON.stringify(counters)).toString("base64");
  const raw = decode(locations);
  const packed: unknown = JSON.parse(raw);
  expect(packed).toEqual([
    ["first.ts", "second.ts"],
    [[[firstLine, 0, 0, 101]], [[9, 0, 0, 101]]],
    [[], []],
    [[], []],
  ]);
  const reframe = (data: string) =>
    zstdCompressSync(data, {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    }).toString("base64");
  const alternate = reframe(raw);
  const alternateHits = reframe(rawHits);
  expect(alternate).not.toBe(locations);
  expect(alternateHits).not.toBe(indexed);
  return {
    locations,
    hits,
    counters,
    reframed: {
      locations: `v20:${alternate}:${indexed}`,
      counters: `v20:${locations}:${alternateHits}`,
    },
  };
}

it("shares coverage locations across file orders and refreshes changed locations", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  const files = (line: number, hits: number, reverse = false) => {
    const map = provider.createCoverageMap();
    const entries = [
      { path: "first.ts", line, hits },
      { path: "second.ts", line: 9, hits: 11 },
    ];
    for (const entry of reverse ? entries.reverse() : entries) {
      map.addFileCoverage({
        path: entry.path,
        statementMap: {
          0: {
            start: { line: entry.line, column: 0 },
            end: { line: entry.line, column: 101 },
          },
        },
        s: { 0: entry.hits },
        fnMap: {},
        branchMap: {},
        f: {},
        b: {},
      });
    }
    return map;
  };
  const shard = (map: ReturnType<typeof files>) => {
    const reporter = new Reporter({});
    reporter.onCoverage(map);
    const report = z.string().parse(reporter.coverage);
    const { locations, hits, counters, reframed } = readGroupedShard(
      report,
      map.fileCoverageFor("first.ts").statementMap[0]!.start.line,
    );
    expect(Object.keys(counters)).toEqual(map.files());
    const keyed: Record<string, unknown> = {};
    const maps: Record<string, unknown> = {};
    const tables: Record<string, unknown> = {};
    const absolute: Record<string, unknown> = {};
    const deltas: Record<string, unknown> = {};
    const original = Object.fromEntries(
      map.files().map((name) => {
        const { s, f, b, path, statementMap, fnMap, branchMap } = map
          .fileCoverageFor(name)
          .toJSON();
        maps[name] = { path, statementMap, fnMap, branchMap };
        tables[name] = [
          path,
          Object.values(statementMap),
          Object.values(fnMap),
          Object.values(branchMap),
        ];
        const { start, end } = statementMap[0]!;
        absolute[name] = [
          path,
          [[start.line, start.column, end.line, end.column]],
          [],
          [],
        ];
        const ranges = [
          [[start.line, start.column, end.line - start.line, end.column]],
          [],
          [],
        ];
        keyed[name] = ranges;
        deltas[name] = [path, ...ranges];
        expect(counters[name]).toEqual([
          Object.values(s),
          Object.values(f),
          Object.values(b),
        ]);
        return [name, { s, f, b }];
      }),
    );
    const json = JSON.stringify(original);
    const previous = JSON.stringify(maps);
    const encoded = zstdCompressSync(previous).toString("base64");
    const v2 = zstdCompressSync(previous + "\n" + json);
    const v3 =
      "v3:" + encoded + ":" + zstdCompressSync(json).toString("base64");
    const v4 = "v4:" + encoded + ":" + hits;
    const encodedTables = (value: Record<string, unknown>) =>
      zstdCompressSync(JSON.stringify(value)).toString("base64") + ":" + hits;
    const legacyRanges = encodedTables(deltas);
    const keyedRanges = encodedTables(keyed);
    return {
      report,
      locations,
      reframed,
      v2: "v2:" + v2.toString("base64"),
      versions: [
        v3,
        v4,
        "v5:" + encodedTables(tables),
        "v6:" + encodedTables(absolute),
        ...[7, 8, 9, 10, 11, 12, 13, 14].map(
          (version) => `v${version}:${legacyRanges}`,
        ),
        ...[15, 16, 17, 18].map((version) => `v${version}:${keyedRanges}`),
        `v19:${locations}:${hits}`,
        ...Object.values(reframed),
      ],
    };
  };
  const first = files(1, 2);
  const second = files(1, 3, true);
  const builder = {
    lastBranch: 0,
    lastFunction: 0,
    lastStatement: 1,
    seen: { "s:1:0:1:1": 0 },
    fnNames: new Map(),
  };
  const original = second.fileCoverageFor("first.ts").toJSON();
  Object.assign(original, { meta: builder });
  const forward = shard(first);
  const backward = shard(second);
  const moved = shard(files(2, 7));
  expect(original).toHaveProperty("meta", builder);
  expect(forward.locations).toBe(backward.locations);
  expect(forward.locations).not.toBe(moved.locations);
  const results: Record<string, number>[][] = [];
  provider.generateReports = async (map) => {
    results.push(
      map.files().map((name) => map.fileCoverageFor(name).getLineCoverage()),
    );
  };
  await provider.mergeReports([backward.report, forward.report, moved.report]);
  for (const [index, previous] of backward.versions.entries())
    await provider.mergeReports([
      previous,
      forward.report,
      moved.versions[index]!,
    ]);
  await provider.mergeReports([backward.v2, forward.v2, moved.report]);
  const legacy = zstdCompressSync(JSON.stringify(second)).toString("base64");
  await provider.mergeReports([first, legacy, moved.report]);
  const pair = [backward.reframed.locations, forward.report];
  await expectLocationReuse(provider, pair, moved.report);
  expect(results).toEqual([
    ...Array(backward.versions.length + 2).fill([{ 9: 33 }, { 1: 5, 2: 7 }]),
    [{ 1: 5, 2: 7 }, { 9: 33 }],
    [{ 9: 33 }, { 1: 5, 2: 7 }],
    [{ 9: 55 }, { 1: 10, 2: 7 }],
  ]);
});

it("keeps an explicit coverage path when it differs from the file key", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  const map = provider.createCoverageMap();
  map.addFileCoverage("key.ts");
  Object.assign(map.fileCoverageFor("key.ts").toJSON(), { path: "actual.ts" });
  const reporter = new Reporter({});
  reporter.onCoverage(map);
  const paths: string[][] = [];
  provider.generateReports = async (merged) => {
    paths.push(merged.files());
  };
  await provider.mergeReports([reporter.coverage, reporter.coverage]);
  expect(paths).toEqual([["actual.ts"]]);
});

it("reads dense hits once and preserves sparse and noncanonical IDs", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const map = (await coverage.getProvider()).createCoverageMap();
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } };
  let reads = 0;
  const dense = {
    path: "dense.ts",
    statementMap: { 0: loc },
    s: {
      get 0() {
        reads++;
        return 0;
      },
    },
    f: {},
    fnMap: {},
    b: {},
    branchMap: {},
  };
  map.addFileCoverage(dense);
  map.addFileCoverage({
    ...dense,
    path: "sparse.ts",
    statementMap: { 0: loc, 2: loc },
    s: { 0: 3, 2: 1 },
  });
  map.addFileCoverage({
    ...dense,
    path: "noncanonical.ts",
    statementMap: { 0: loc, "01": loc },
    s: Object.defineProperty({ 0: 3, "01": 1 }, 1, { value: 7 }),
  });
  const reporter = new Reporter({});
  reporter.onCoverage(map);
  expect(reads).toBe(1);
  const hits = z.string().parse(reporter.coverage).split(":")[2]!;
  expect(
    JSON.parse(zstdDecompressSync(Buffer.from(hits, "base64")).toString()),
  ).toEqual({
    "dense.ts": [[0], [], []],
    "sparse.ts": { s: { 0: 3, 2: 1 }, f: {}, b: {} },
    "noncanonical.ts": { s: { 0: 3, "01": 1 }, f: {}, b: {} },
  });
});

it("preserves open-ended, omitted and annotated positions across the coverage JSON boundary", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const loc = {
    start: { line: 1, column: 2 },
    end: { line: 3, column: Infinity },
  };
  const branch = {
    loc,
    locations: [
      { start: {}, end: {} },
      { ...loc, skip: true },
    ],
  };
  const legacy = [
    [
      [1, 2, 3, null],
      [9, 1, 10, 5],
    ],
    [],
    [],
  ];
  expect(unpackRanges(legacy, "ranges")).toBe(true);
  expect(legacy[0]).toEqual([
    { start: loc.start, end: { line: 3, column: null } },
    { start: { line: 9, column: 1 }, end: { line: 10, column: 5 } },
  ]);
  const later = { start: { line: 9, column: 1 }, end: { line: 10, column: 5 } };
  const tables = [[loc, later], [{ decl: loc, loc }], [branch]];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  const packed = JSON.parse(JSON.stringify(tables));
  expect(packed[0]).toEqual([20103, -1_080_107]);
  expect(packed[1]).toEqual([{ decl: [-8, 2, 2], loc: 20003 }]);
  expect(branch.loc).toBe(loc);
  for (const format of ["deltas", "rows"]) {
    expect(unpackRanges(structuredClone(packed), format)).toBe(false);
    const previous = [
      [
        [1, 2, 2, null],
        [8, 1, 1, 5],
      ],
      [{ decl: [-8, 2, 2, null], loc: [0, 2, 2, null] }],
      [{ ...branch, loc: [0, 2, 2, null] }],
    ];
    expect(unpackRanges(previous, format)).toBe(true);
    expect(JSON.stringify(previous)).toBe(expected);
  }
  expect(packed[2][0].locations[0]).toBe(-1);
  expect(unpackRanges(packed, "finite")).toBe(true);
  expect(JSON.stringify(packed)).toBe(expected);
});

it("packs missing branch positions without advancing the line delta", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const missing = { line: undefined, column: undefined };
  const loc = { start: { line: 7, column: 2 }, end: { line: 7, column: null } };
  const partial = { start: { line: 7 }, end: {} };
  const annotated = { start: {}, end: {}, skip: true };
  const locations = [{ start: missing, end: missing }, partial, annotated, loc];
  const tables = [[], [], [{ loc, type: "if", locations, line: 7 }]];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(tables[2]).toEqual([["if", [-1, partial, annotated, 3], 703]]);
  expect(unpackRanges(structuredClone(tables), "numeric")).toBe(false);
  expect(unpackRanges(tables, "omitted")).toBe(true);
  expect(JSON.stringify(tables)).toBe(expected);
  expect(unpackRanges([[-2], [], []], "omitted")).toBe(false);
});

it("keeps open single-line ranges distinct from finite zero columns", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const start = { line: 4, column: 0 };
  const open = { start, end: { line: 4, column: null } };
  const closed = { start, end: start };
  const tables = [
    [open, closed],
    [],
    [{ loc: open, type: "if", locations: [open], line: 4 }],
  ];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(tables).toEqual([[401, -2], [], [["if", [1], 1]]]);
  expect(unpackRanges(structuredClone(tables), "short-ranges")).toBe(false);
  expect(unpackRanges(structuredClone(tables), "omitted")).toBe(false);
  expect(unpackRanges(tables, "finite")).toBe(true);
  expect(JSON.stringify(tables)).toBe(expected);
  const previous = [
    [
      [4, 0],
      [0, 0, 0, 0],
    ],
    [],
    [["if", [[0, 0]], [0, 0]]],
  ];
  expect(unpackRanges(previous, "short-ranges")).toBe(true);
  expect(JSON.stringify(previous)).toBe(expected);
  for (const range of [
    [],
    [1],
    [1, null],
    [1, 0, null],
    [Number.MAX_SAFE_INTEGER, 0, 1],
    [1, 2, 3, 4, 5],
  ]) {
    expect(unpackRanges([[range], [], []], "short-ranges")).toBe(false);
  }
});

it("keeps finite range digits separate from missing positions and checks decoded lines", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const finite = (line: number, column: number, span: number, end: number) => ({
    start: { line, column },
    end: { line: line + span, column: end },
  });
  const tables = [
    [
      finite(99, 99, 99, 99),
      finite(199, 0, 0, 0),
      finite(200, 100, 0, 0),
      finite(201, 0, 100, 0),
      finite(202, 0, 0, 100),
      finite(203, 0, 0, -1),
    ],
    [],
    [],
  ];
  const expected = structuredClone(tables);
  expect(packRanges(tables)).toBe(true);
  expect(tables[0]).toEqual([
    -100_000_001,
    [100, 0, 0, 0],
    [1, 100, 0, 0],
    [1, 0, 100, 0],
    [1, 0, 0, 100],
    [1, 0, 0, -1],
  ]);
  expect(unpackRanges(tables, "finite")).toBe(true);
  expect(tables).toEqual(expected);
  for (const value of [-100_000_002, -2.5, -1.5, -Infinity])
    expect(unpackRanges([[value], [], []], "finite")).toBe(false);
  for (const value of [-10_002, -1_000_002])
    expect(
      unpackRanges([[[Number.MAX_SAFE_INTEGER, 0], value], [], []], "finite"),
    ).toBe(false);
});

it("falls back for large open ranges and rejects invalid numeric coverage", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const open = (line: number, column: number, span: number) => ({
    start: { line, column },
    end: { line: line + span, column: null },
  });
  const tables = [
    [open(99, 99, 99), open(199, 0, 0), open(200, 100, 0), open(201, 0, 100)],
    [],
    [],
  ];
  const expected = structuredClone(tables);
  expect(packRanges(tables)).toBe(true);
  expect(tables[0]).toEqual([1_000_000, [100, 0], [1, 100], [1, 0, 100]]);
  expect(unpackRanges(tables, "numeric")).toBe(true);
  expect(tables).toEqual(expected);
  for (const value of [-1, 0, 1.5, 1_000_001])
    expect(unpackRanges([[value], [], []], "numeric")).toBe(false);
  for (const value of [101, 10_001])
    expect(
      unpackRanges([[[Number.MAX_SAFE_INTEGER, 0], value], [], []], "numeric"),
    ).toBe(false);
});

it("omits only anonymous names matching their function row index", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } };
  const fn = (name: string) => ({ name, decl: loc, loc, line: 1 });
  const tables = [
    [],
    [
      fn("named"),
      fn("(anonymous_1)"),
      fn("(anonymous_1)"),
      fn("(anonymous_03)"),
      { ...fn("(anonymous_4)"), skip: true },
      { ...fn("(anonymous_5)"), decl: { ...loc, end: { line: 1, column: 2 } } },
      ...Array.from({ length: 64 }, (_, i) => fn(`(anonymous_${i + 6})`)),
    ],
    [],
  ];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(tables[1]?.[1]).toEqual([-6, -6]);
  expect(tables[1]?.[5]).toEqual([-4, -6]);
  expect(tables[1]?.at(-1)).toEqual([-6, -6]);
  expect(unpackRanges(structuredClone(tables), "finite")).toBe(false);
  expect(unpackRanges(tables, "anonymous")).toBe(true);
  expect(JSON.stringify(tables)).toBe(expected);
  expect(unpackRanges([[], [[1, 0]], []], "anonymous")).toBe(false);
  expect(unpackRanges([[], [[1, loc]], []], "anonymous")).toBe(false);
  expect(unpackRanges([[], [], [[1, 1]]], "anonymous")).toBe(false);
});

it("packs two-arm coverage branches in delta order and rejects invalid pairs", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: null } };
  const arm = { start: { line: 2, column: 1 }, end: { line: 2, column: null } };
  const missing = { start: {}, end: {} };
  const branches = ["if", "binary-expr", "cond-expr"].map((type) => ({
    loc,
    type,
    locations: [arm, missing],
    line: 1,
  }));
  const tables = [[], [], branches];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(branches).toEqual([
    [101, 102, -1, 0],
    [[-1, 0], 102, -1, 1],
    [[-1, 0], 102, -1, 2],
  ]);
  expect(unpackRanges(structuredClone(tables), "anonymous")).toBe(false);
  expect(unpackRanges(tables, "pairs")).toBe(true);
  expect(JSON.stringify(tables)).toBe(expected);
  for (const code of [-1, 3, 1.5, "0", null])
    expect(unpackRanges([[], [], [[1, 1, 1, code]]], "pairs")).toBe(false);
  expect(unpackRanges([[], [], [[1, 1, 0, 0]]], "pairs")).toBe(false);
});

it("stores an if location once only for an identical first arm and absent second position", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const open = {
    start: { line: 3, column: 2 },
    end: { line: 4, column: null },
  };
  const finite = { start: { line: 5, column: 0 }, end: { line: 5, column: 7 } };
  const absent = { start: {}, end: {} };
  const branch = (loc: typeof open | typeof finite) => ({
    loc,
    type: "if",
    locations: [structuredClone(loc), absent],
    line: loc.start.line,
  });
  const first = branch(open);
  const rows = [
    first,
    branch(finite),
    {
      ...branch(finite),
      locations: [{ ...finite, end: { line: 5, column: 6 } }, absent],
    },
    { ...first, type: "binary-expr" },
    { ...branch(finite), locations: [finite, open] },
    branch({ ...open, start: { line: 1, column: 2 } }),
  ];
  const expected = structuredClone(rows);
  const tables = [[], [], rows];
  expect(packRanges(tables)).toBe(true);
  expect(rows.slice(0, 2)).toEqual([10303, -20009]);
  expect(rows.slice(2).every(Array.isArray)).toBe(true);
  expect(unpackRanges(structuredClone(tables), "pairs")).toBe(false);
  expect(unpackRanges(tables, "implicit-if")).toBe(true);
  expect(rows).toEqual(expected);
  expect(rows[0]!.loc.start).not.toBe(rows[0]!.locations[0]!.start);
  expect(rows[1]!.loc.end).not.toBe(rows[1]!.locations[0]!.end);
  for (const invalid of [0, -1, 1.5, 1000001])
    expect(unpackRanges([[], [], [invalid]], "implicit-if")).toBe(false);
});

it("derives binary branch bounds only from matching outer operands", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const left = { start: { line: 3, column: 2 }, end: { line: 3, column: 5 } };
  const right = {
    start: { line: 5, column: 4 },
    end: { line: 5, column: null },
  };
  const loc = { start: { ...left.start }, end: { ...right.end } };
  const pair = { loc, type: "binary-expr", locations: [left, right], line: 3 };
  const rows = [
    pair,
    { ...pair, locations: [left, left, right] },
    { ...pair, loc: { ...loc, start: { line: 3, column: 1 } } },
    { ...pair, loc: { ...loc, end: { line: 5, column: 9 } } },
    { ...pair, loc: { ...loc, skip: true } },
    { ...pair, loc: { ...loc, start: { ...loc.start, skip: true } } },
    { ...pair, line: 4 },
    { ...pair, skip: true },
    { ...pair, type: "cond-expr" },
  ];
  const expected = structuredClone(rows);
  const tables = [[], [], rows];
  expect(packRanges(tables)).toBe(true);
  expect(rows[0]).toEqual([-30207, 205]);
  expect(rows[1]).toEqual([[[-2, 2, 0, 5], -207, 205]]);
  expect(pair.locations).toEqual([left, right]);
  expect(
    rows.slice(2).every((row) => !Array.isArray(row) || row.length > 2),
  ).toBe(true);
  expect(unpackRanges(structuredClone(tables), "implicit-if")).toBe(false);
  expect(unpackRanges(tables, "binary-span")).toBe(true);
  expect(rows).toEqual(expected);
  expect(rows[0]!.loc.start).not.toBe(rows[0]!.locations[0]!.start);
  expect(rows[0]!.loc.end).not.toBe(rows[0]!.locations[1]!.end);
  for (const invalid of [
    [null],
    [[]],
    [[1]],
    [[1, 1]],
    [-1, 1],
    [1, -1],
    [[1, 0, 1]],
  ])
    expect(unpackRanges([[], [], [invalid]], "binary-span")).toBe(false);
});

it("omits only redundant function and branch lines in coverage rows", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const decl = { start: { line: 2, column: 0 }, end: { line: 2, column: 104 } };
  const loc = { start: { line: 5, column: 1 }, end: { line: 9, column: 103 } };
  const fn = { name: "example", decl, loc, line: 5 };
  const branch = { loc, type: "custom", locations: [decl, loc], line: 5 };
  const tables = [
    [],
    [fn, { ...fn, line: 2 }],
    [branch, { ...branch, skip: true }],
  ];
  const expected = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  const packed = JSON.parse(JSON.stringify(tables));
  expect(packed[1][0]).toEqual(["example", [2, 0, 0, 104], [3, 1, 4, 103]]);
  expect(packed[1][1]).toHaveProperty("line", 2);
  expect(packed[2][0]).toEqual([
    "custom",
    [
      [-3, 0, 0, 104],
      [3, 1, 4, 103],
    ],
    [0, 1, 4, 103],
  ]);
  expect(packed[2][1]).toHaveProperty("skip", true);
  expect(unpackRanges(structuredClone(packed), "deltas")).toBe(false);
  const malformed = structuredClone(packed);
  malformed[2][0][1][1] = [3, 1, 4];
  expect(unpackRanges(malformed, "rows")).toBe(false);
  const locations: unknown = packed[2][0][1];
  expect(unpackRanges(packed, "rows")).toBe(true);
  expect(packed[2][0].locations).toBe(locations);
  expect(JSON.stringify(packed)).toBe(expected);
  expect(fn.loc).toBe(loc);
  expect(branch.locations).toEqual([decl, loc]);
});

it("preserves extreme coverage lines without rounding and rejects overflowing deltas", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const line = (n: number) => ({
    start: { line: n, column: 0 },
    end: { line: n, column: 1 },
  });
  const max = Number.MAX_SAFE_INTEGER;
  const statements = [line(max), line(-max), line(max - 1)];
  const tables = [statements, [], []];
  const original = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(statements).toEqual([[max, 0, 0, 1], line(-max), [-1, 0, 0, 1]]);
  expect(unpackRanges(tables, "deltas")).toBe(true);
  expect(JSON.stringify(tables)).toBe(original);
  const overflowStart = [
    [max, 0, 0, 1],
    [1, 0, 0, 1],
  ];
  const overflowEnd = [[max, 0, 1, 1]];
  for (const rows of [overflowStart, overflowEnd])
    expect(unpackRanges([rows, [], []], "deltas")).toBe(false);
});

it("packs branch hit pairs without changing mixed rows or older shards", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  const map = provider.createCoverageMap();
  const rows = [[0, 4], [2], [3, 0], [5, 6, 7], [8, 9]];
  const branchMap = Object.fromEntries(
    rows.map((row, index) => {
      const line = index + 1;
      const loc = { start: { line, column: 0 }, end: { line, column: 2 } };
      return [
        index,
        { type: "if" as const, line, loc, locations: row.map(() => loc) },
      ];
    }),
  );
  map.addFileCoverage({
    path: "mixed.ts",
    statementMap: {},
    fnMap: {},
    branchMap,
    s: {},
    f: {},
    b: Object.fromEntries(rows.entries()),
  });
  const reporter = new Reporter({});
  reporter.onCoverage(map);
  const [version, locations, hits] = z
    .tuple([z.string(), z.string(), z.string()])
    .parse(z.string().parse(reporter.coverage).split(":"));
  expect(
    JSON.parse(zstdDecompressSync(Buffer.from(hits, "base64")).toString()),
  ).toEqual({
    "mixed.ts": [[], [], [0, 4, [2], 3, 0, [5, 6, 7], 8, 9]],
  });
  expect(version).toBe("v18");
  const withRows = (prefix: string, values: unknown[]) => {
    const counters = JSON.stringify({ "mixed.ts": [[], [], values] });
    return `${prefix}:${locations}:${zstdCompressSync(counters).toString("base64")}`;
  };
  const previous = withRows("v15", rows);
  const paired = `v16:${locations}:${hits}`;
  map.addFileCoverage("empty.ts");
  const grouped = new Reporter({});
  grouped.onCoverage(map);
  expect(grouped.coverage).toMatch(/^v20:/);
  const totals: unknown[] = [];
  provider.generateReports = async (merged) => {
    totals.push(merged.fileCoverageFor("mixed.ts").b);
  };
  await provider.mergeReports([previous, paired, previous]);
  await provider.mergeReports([paired, reporter.coverage, paired]);
  await provider.mergeReports([previous, reporter.coverage, previous]);
  await provider.mergeReports([reporter.coverage, previous, reporter.coverage]);
  await provider.mergeReports([
    grouped.coverage,
    grouped.coverage,
    grouped.coverage,
  ]);
  await provider.mergeReports([
    grouped.coverage,
    reporter.coverage,
    grouped.coverage,
  ]);
  const expected = {
    0: [0, 12],
    1: [6],
    2: [9, 0],
    3: [15, 18, 21],
    4: [24, 27],
  };
  expect(totals).toEqual(Array(6).fill(expected));
  for (const invalid of [[1], [2, [3]], [null, 4], [5, 1.5]])
    for (const prefix of ["v17", version])
      await expect(
        provider.mergeReports([withRows(prefix, invalid)]),
      ).rejects.toThrow("Invalid coverage counters");
});

it("matches Istanbul for repeated hits and files that need location merging", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } };
  const other = { start: { line: 2, column: 0 }, end: { line: 2, column: 4 } };
  const later = { start: { line: 1, column: 6 }, end: { line: 1, column: 8 } };
  const shards = [1, 2, 4, 8].map((hits) => {
    const map = provider.createCoverageMap();
    const file = {
      path: "aligned.ts",
      statementMap: { 0: loc },
      s: { 0: hits },
      fnMap: { 0: { name: "(anonymous_0)", decl: loc, loc, line: 1 } },
      f: { 0: hits + 1 },
      branchMap: { 0: { type: "if", line: 1, loc, locations: [loc, other] } },
      b: { 0: [hits, 1] },
    };
    map.addFileCoverage(file);
    map.addFileCoverage({
      ...file,
      path: "duplicate.ts",
      statementMap: { 0: loc, 1: loc },
      s: { 0: 100, 1: hits },
      b: { 0: [hits + 10, 2] },
    });
    map.addFileCoverage({
      ...file,
      path: "duplicate-after-first.ts",
      statementMap: { 0: loc, 1: later, 2: other, 3: later },
      s: { 0: hits, 1: 100, 2: hits, 3: hits },
    });
    map.addFileCoverage({
      ...file,
      path: "duplicate-after-line-reversal.ts",
      statementMap: { 0: loc, 1: other, 2: later, 3: loc },
      s: { 0: 100, 1: hits, 2: hits, 3: hits },
    });
    map.addFileCoverage({
      ...file,
      path: "partial.ts",
      s: hits === 4 ? {} : file.s,
    });
    map.addFileCoverage({
      ...file,
      path: "short-branch.ts",
      b: { 0: hits === 4 ? [hits] : [hits, 1] },
    });
    map.addFileCoverage({
      ...file,
      path: "long-branch.ts",
      b: { 0: hits === 4 ? [hits, 1, 2] : [hits, 1] },
    });
    map.addFileCoverage({
      ...file,
      path: "sparse.ts",
      statementMap: { 3: loc },
      s: { 3: hits },
    });
    map.addFileCoverage({
      ...file,
      path: "non-index.ts",
      statementMap: { 0: loc, "01": other },
      s: { 0: hits, "01": hits + 1 },
    });
    map.addFileCoverage({
      ...file,
      path: "sparse-after-prefix.ts",
      statementMap: { 0: loc, 1: later, 3: other },
      s: { 0: hits, 1: hits + 1, 3: hits + 2 },
      fnMap: {
        0: file.fnMap[0],
        3: { name: "other", decl: other, loc: other, line: 2 },
      },
      f: { 0: hits, 3: hits + 3 },
      branchMap: {
        0: file.branchMap[0],
        3: { type: "if", line: 2, loc: other, locations: [other] },
      },
      b: { 0: [hits, 1], 3: [hits + 4] },
    });
    map.addFileCoverage({
      ...file,
      path: "unused-location.ts",
      statementMap: { 0: loc, 1: other },
    });
    map.addFileCoverage({
      ...file,
      path: "same-name.ts",
      fnMap: {
        0: file.fnMap[0],
        1: { name: "(anonymous_0)", decl: other, loc: other, line: 2 },
      },
      f: { 0: hits, 1: hits + 2 },
    });
    map.addFileCoverage({
      ...file,
      path: "same-function-body.ts",
      fnMap: {
        0: file.fnMap[0],
        1: { name: "second", decl: other, loc, line: 2 },
      },
      f: { 0: hits, 1: hits + 2 },
    });
    map.addFileCoverage({
      ...file,
      path: "same-branch-start.ts",
      branchMap: {
        0: file.branchMap[0],
        1: { type: "if", line: 2, loc: other, locations: [loc] },
      },
      b: { 0: [hits, 1], 1: [hits + 3] },
    });
    const skipped = { ...loc, skip: true };
    map.addFileCoverage({
      ...file,
      path: "annotated.ts",
      statementMap: { 0: skipped },
      fnMap: { 0: { ...file.fnMap[0], decl: skipped } },
      branchMap: { 0: { ...file.branchMap[0], locations: [skipped, other] } },
    });
    map.addFileCoverage({ ...file, path: "logical.ts", bT: { 0: [1, 0] } });
    map.addFileCoverage({ ...file, path: "placeholder.ts", all: true });
    return map;
  });
  const reports = shards.map((map) => {
    const reporter = new Reporter({});
    reporter.onCoverage(map);
    return reporter.coverage;
  });
  const results: unknown[] = [];
  provider.generateReports = async (map) => {
    expect(map.fileCoverageFor("aligned.ts").toJSON()).toMatchObject({
      s: { 0: 15 },
      f: { 0: 19 },
      b: { 0: [15, 4] },
    });
    expect(map.fileCoverageFor("duplicate.ts").b).toEqual({ 0: [55, 8] });
    results.push(map.toJSON());
  };
  await provider.mergeReports(shards);
  await provider.mergeReports(reports);
  expect(results).toHaveLength(2);
  expect(results[1]).toEqual(results[0]);
});

it("rejects missing or misassigned file indexes before merging coverage counters", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const provider = await coverage.getProvider();
  const encode = (value: unknown) =>
    zstdCompressSync(JSON.stringify(value)).toString("base64");
  const paths = ["a.ts", "b.ts"];
  const columns = [[], []];
  const locations = encode([paths, columns, columns, columns]);
  const rows = [
    [[], [], []],
    [[], [], []],
  ];
  const digest = hash("sha256", JSON.stringify(paths));
  for (const data of [
    [digest, [0], rows],
    [digest, [0, 1], rows.slice(1)],
    [digest, [0, 0], rows],
    [digest, [1, 0], rows],
    [digest, [0, 2], rows],
    [digest, [0, "1"], rows],
    [hash("sha256", JSON.stringify(["a.ts", "c.ts"])), [0, 1], rows],
  ])
    await expect(
      provider.mergeReports([`v20:${locations}:${encode(data)}`]),
    ).rejects.toThrow("Mismatched coverage files");
  await expect(
    provider.mergeReports([`v20:${locations}:${encode({})}`]),
  ).rejects.toThrow("Invalid coverage counters");
});

it("stops at invalid coverage before loading another shard", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const provider = await coverage.getProvider();
  const reports = [{ "missing-counters.ts": {} }];
  let readNext = false;
  Object.defineProperty(reports, 1, {
    get() {
      readNext = true;
      return {};
    },
  });
  await expect(provider.mergeReports(reports)).rejects.toThrow(
    "Invalid file coverage object",
  );
  expect(readNext).toBe(false);
  const locations = zstdCompressSync('{"one.ts":{}}').toString("base64");
  const hits = zstdCompressSync('{"other.ts":{}}').toString("base64");
  await expect(provider.mergeReports([`v3:${locations}`])).rejects.toThrow(
    "Missing coverage counters",
  );
  await expect(
    provider.mergeReports([`v3:${locations}:${hits}`]),
  ).rejects.toThrow("Mismatched coverage files");
  const malformed = zstdCompressSync('{"one.ts":[[],{},[]]}').toString(
    "base64",
  );
  await expect(
    provider.mergeReports([`v4:${locations}:${malformed}`]),
  ).rejects.toThrow("Invalid coverage counters");
  await expect(
    provider.mergeReports([`v5:${malformed}:${hits}`]),
  ).rejects.toThrow("Invalid coverage locations");
  const keyed = zstdCompressSync('{"one.ts":[[],[],[]]}').toString("base64");
  await expect(provider.mergeReports([`v14:${keyed}:${hits}`])).rejects.toThrow(
    "Invalid coverage locations",
  );
  const truncated = zstdCompressSync('{"one.ts":["one.ts",[],[]]}').toString(
    "base64",
  );
  await expect(
    provider.mergeReports([`v15:${truncated}:${hits}`]),
  ).rejects.toThrow("Invalid coverage locations");
  const invalidRange = zstdCompressSync(
    '{"one.ts":["one.ts",[[1,0,1]],[],[]]}',
  ).toString("base64");
  await expect(
    provider.mergeReports([`v6:${invalidRange}:${hits}`]),
  ).rejects.toThrow("Invalid coverage locations");
  const invalidRow = zstdCompressSync(
    '{"one.ts":["one.ts",[],[],[["if",[],[0,0,0,1],2]]]}',
  ).toString("base64");
  await expect(
    provider.mergeReports([`v8:${invalidRow}:${hits}`]),
  ).rejects.toThrow("Invalid coverage locations");
  for (const columns of [
    null,
    [[], [], []],
    [["one.ts"], [], [[]], [[]]],
    [[1], [[]], [[]], [[]]],
    [
      ["one.ts", "one.ts"],
      [[], []],
      [[], []],
      [[], []],
    ],
    [["one.ts"], [null], [[]], [[]]],
  ]) {
    const encoded = zstdCompressSync(JSON.stringify(columns)).toString(
      "base64",
    );
    await expect(
      provider.mergeReports([`v19:${encoded}:${hits}`]),
    ).rejects.toThrow("Invalid coverage locations");
  }
  const mismatched = zstdCompressSync('{"one.ts":{}}\n{"other.ts":{}}');
  await expect(
    provider.mergeReports(["v2:" + mismatched.toString("base64")]),
  ).rejects.toThrow("Mismatched coverage files");
});

async function checkAnnotatedBlob(path: string) {
  const entries = z
    .array(z.unknown())
    .parse(JSON.parse(await readFile(path, "utf8")));
  const records = entries.filter(
    (entry) => typeof entry === "object" && entry !== null,
  );
  const cases = z
    .array(
      z.object({
        annotations: z.string(),
        artifacts: z.string(),
        benchmarks: z.string(),
        meta: z.string(),
        tags: z.string(),
      }),
    )
    .parse(records.filter((entry) => Object.hasOwn(entry, "annotations")));
  expect(cases).toHaveLength(3);
  expect(new Set(cases.map((row) => row.annotations)).size).toBe(2);
  for (const key of ["artifacts", "benchmarks"] as const)
    expect(new Set(cases.map((row) => row[key])).size).toBe(1);
  for (const key of ["meta", "tags"] as const)
    expect(new Set(cases.map((row) => row[key])).size).toBe(3);
  return records;
}

it("writes each Vite graph once and keeps diagnostics for projects sharing it", async () => {
  const root = await createTestTempDirectory("rea-shared-graph-");
  const vitest = fileURLToPath(
    new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  const reporter = fileURLToPath(
    new URL("../../../scripts/ci/coverage-blob-reporter.mjs", import.meta.url),
  );
  const projects = ["first", "second", "separate"].map((name) => ({
    extends: true,
    ...(name === "separate"
      ? { resolve: { alias: { demo: "isolated" } } }
      : {}),
    test: { name, globals: true, include: [name + ".test.js"] },
  }));
  await writeFile(
    join(root, "vitest.config.mjs"),
    `export default { test: { fsModuleCache: false, maxWorkers: 1, projects: ${JSON.stringify(projects)} } };`,
  );
  for (const { test } of projects)
    await writeFile(
      join(root, test.include[0]!),
      test.name === "second"
        ? 'import { fail } from "./helper.js"; describe("nested", () => it("second", async (ctx) => { await ctx.annotate("retained"); fail(); }));'
        : `it("${test.name}", () => expect(true).toBe(true));`,
    );
  await writeFile(
    join(root, "helper.js"),
    'export function fail() { throw new Error("shared graph failure"); }',
  );
  const run = (...args: string[]) =>
    execute(process.execPath, [vitest, ...args], {
      cwd: root,
      env: { ...process.env, VITEST_BLOB_LABEL: "shared" },
      timeout: runningTestDeadline(),
    });
  await expect(run("run", `--reporter=${reporter}`)).rejects.toMatchObject({
    code: 1,
  });
  const records = await checkAnnotatedBlob(
    join(root, ".vitest/blob/blob-shared.json"),
  );
  expect(
    records.filter((entry) => Object.hasOwn(entry, "external")),
  ).toHaveLength(3);
  expect(records.filter((entry) => Object.hasOwn(entry, "ssr"))).toHaveLength(
    2,
  );
  await writeFile(
    join(root, "inspect.mjs"),
    `import { writeFileSync } from "node:fs";
    import { basename } from "node:path";
    export default class {
      onInit(ctx) {
        const files = ctx.projects.map(project => {
          const graph = project.vite.environments.ssr.moduleGraph;
          const names = new Set(Array.from(graph.idToModuleMap.keys(), id => basename(id)));
          return [project.name, ["helper.js", "separate.test.js"].filter(name => names.has(name))];
        });
        writeFileSync("graphs.json", JSON.stringify(Object.fromEntries(files)));
      }
      onTestRunEnd(modules) {
        const cases = modules.flatMap(module => Array.from(module.children.allTests(), test => {
          for (const field of ["annotations", "artifacts", "benchmarks"]) {
            if (test[field]() === test[field]()) throw new Error(field + " returned a shared list");
          }
          return [test.fullName, test.annotations().map(entry => entry.message)];
        }));
        writeFileSync("annotations.json", JSON.stringify(Object.fromEntries(cases)));
      }
    }`,
  );
  const failure = await run(
    "--merge-reports",
    "--reporter=default",
    "--reporter=./inspect.mjs",
  ).catch((cause: unknown) => cause);
  const { stderr } = z
    .object({ code: z.literal(1), stderr: z.string() })
    .parse(failure);
  expect(stripVTControlCharacters(stderr)).toMatch(
    /shared graph failure[\s\S]*helper\.js:1:\d+/u,
  );
  expect(
    JSON.parse(await readFile(join(root, "annotations.json"), "utf8")),
  ).toEqual({
    first: [],
    "nested > second": ["retained"],
    separate: [],
  });
  expect(JSON.parse(await readFile(join(root, "graphs.json"), "utf8"))).toEqual(
    {
      first: ["helper.js"],
      second: ["helper.js"],
      separate: ["separate.test.js"],
    },
  );
});

it("closes HTML and LCOV outputs and retains both failures", async () => {
  const { createContext } = await import("@vitest/istanbul-lib-report");
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-files-reporter.mjs");
  const provider = await coverage.getProvider();
  const context = createContext({ coverageMap: provider.createCoverageMap() });
  const writeFailure = new Error("HTML write failed");
  const closeFailure = new Error("LCOV close failed");
  const closed: string[] = [];
  const writeFile = (name: string) => ({
    write() {
      if (name === "index.html") throw writeFailure;
    },
    println() {},
    close() {
      closed.push(name);
      if (name === "lcov.info") throw closeFailure;
    },
  });
  const directories: string[] = [];
  Object.defineProperty(context, "writer", {
    value: {
      writeFile,
      writerForDir(dir: string) {
        directories.push(dir);
        return { writeFile, copyFile() {} };
      },
    },
  });

  expect(() => new Reporter({}).execute(context)).toThrow(
    expect.objectContaining({ errors: [writeFailure, closeFailure] }),
  );
  expect(directories).toEqual(["lcov-report"]);
  expect(closed.toSorted()).toEqual([
    "coverage-summary.json",
    "index.html",
    "lcov.info",
  ]);
});

it("merges coverage from complementary CI shards and enforces global thresholds", async () => {
  const root = await createTestTempDirectory("rea-ci-coverage-");
  const vitest = fileURLToPath(
    new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  const blob = fileURLToPath(
    new URL("../../../scripts/ci/coverage-blob-reporter.mjs", import.meta.url),
  );
  const provider = fileURLToPath(
    new URL("../../../scripts/ci/coverage-merge-provider.mjs", import.meta.url),
  );
  const coverageFiles = fileURLToPath(
    new URL("../../../scripts/ci/coverage-files-reporter.mjs", import.meta.url),
  );
  await writeFile(
    join(root, "vitest.config.mjs"),
    'export default { test: { globals: true, fsModuleCache: false, coverage: { include: ["logic.js", "nested/unused.js"] } } };',
  );
  await writeFile(
    join(root, "logic.js"),
    "export const sign = x => x > 0 ? 1 : -1;",
  );
  await mkdir(join(root, "nested"));
  const unusedName = "unused".repeat(24_000);
  await writeFile(
    join(root, "nested/unused.js"),
    `export function ${unusedName}() { return "東京🚀"; }`,
  );
  for (const value of [1, -1]) {
    await writeFile(
      join(root, `sign${value}.test.js`),
      `import { sign } from "./logic.js";
       it("checks ${value}", () => expect(sign(${value})).toBe(${value}));
       it("checks scaled ${value}", () => expect(sign(2 * ${value})).toBe(${value}));
       it("diagnostic ${value}", async (ctx) => { await ctx.annotate("retained ${value}"); });`,
    );
  }
  const run = (args: string[]) =>
    execute(process.execPath, [vitest, ...args, "--coverage.enabled"], {
      cwd: root,
      timeout: runningTestDeadline(),
    });
  for (const shard of [1, 2]) {
    await run([
      "run",
      `--shard=${shard}/2`,
      "--coverage.provider=v8",
      "--coverage.reporter=text-summary",
      `--reporter=${blob}`,
    ]);
  }
  const directory = join(root, ".vitest/blob");
  const reports = await readdir(directory);
  expect(reports).toHaveLength(2);
  for (const report of reports)
    await checkAnnotatedBlob(join(directory, report));
  const merge = [
    "--merge-reports",
    "--coverage.provider=custom",
    `--coverage.customProviderModule=${provider}`,
    `--reporter=${junitReporter}`,
    "--outputFile.junit=test-results.xml",
  ];
  await run([
    ...merge,
    "--coverage.reporter=json-summary",
    "--coverage.reporter=lcov",
    "--coverage.thresholds.branches=100",
  ]);
  const info = await readFile(join(root, "coverage/lcov.info"), "utf8");
  expect(info).toContain("SF:logic.js");
  expect(info).toContain("SF:" + join("nested", "unused.js"));
  expect(info).toContain(unusedName);
  expect(info.endsWith("end_of_record\n")).toBe(true);
  const xml = await readFile(join(root, "test-results.xml"), "utf8");
  expect(xml).toContain('name="checks 1"');
  expect(xml).toContain('name="checks -1"');
  for (const value of [1, -1])
    expect(xml).toContain(`value="retained ${value}"`);
  expect(xml.match(/<property /gu)).toHaveLength(2);
  const summaryPath = join(root, "coverage/coverage-summary.json");
  const summaryText = await readFile(summaryPath, "utf8");
  const summary = JSON.parse(summaryText) as unknown;
  expect(summary).toMatchObject({
    [join(root, "logic.js")]: {
      branches: { pct: 100 },
      functions: { covered: 1 },
    },
    [join(root, "nested/unused.js")]: { functions: { covered: 0, total: 1 } },
  });
  const readPage = async (path: string) => {
    const html = await readFile(
      join(root, "coverage/lcov-report", basename(root), path),
      "utf8",
    );
    return html.replace(
      /(>Vitest<\/a>\s+at )\d{4}-\d{2}-\d{2}T[\d:.]+Z/u,
      "$1",
    );
  };
  const page = await readPage("nested/unused.js.html");
  expect(page.length).toBeGreaterThan(64 * 1024);
  expect(page).toContain("東京🚀");
  const index = await readPage("index.html");
  expect(index).toContain("logic.js");
  await rm(join(root, "coverage"), { recursive: true });
  await expect(
    run([
      ...merge,
      `--coverage.reporter=${coverageFiles}`,
      "--coverage.thresholds.functions=100",
    ]),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("threshold"),
  });
  expect(await readFile(summaryPath, "utf8")).toBe(summaryText);
  expect(await readFile(join(root, "coverage/lcov.info"), "utf8")).toBe(info);
  expect(await readPage("index.html")).toBe(index);
  expect(await readPage("nested/unused.js.html")).toBe(page);
});

it("recovers complete module costs from real blob reports without executing tests again", async () => {
  const root = await createTestTempDirectory("rea-ci-module-timing-");
  const config = join(root, "vitest.config.mjs");
  await writeFile(
    config,
    'export default { test: { fsModuleCache: false, globals: true, include: ["sample.test.js"], maxWorkers: 1 } };',
  );
  await writeFile(
    join(root, "sample.test.js"),
    [
      'import { writeFileSync } from "node:fs";',
      "beforeAll(() => new Promise(resolve => setTimeout(resolve, 80)));",
      "afterAll(() => new Promise(resolve => setTimeout(resolve, 80)));",
      'it("has cheap assertions and expensive outer hooks", () => { writeFileSync("executed", "yes"); expect(1).toBe(1); });',
    ].join("\n"),
  );
  const vitest = fileURLToPath(
    new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  const reporter = fileURLToPath(
    new URL("../../../scripts/ci/test-timing-reporter.mjs", import.meta.url),
  );
  const run = (args: string[]) =>
    execute(process.execPath, [vitest, ...args, "--config", config], {
      cwd: root,
      env: process.env,
      timeout: runningTestDeadline(),
    });
  await run(["run", "--reporter=blob"]);
  expect(await readFile(join(root, "executed"), "utf8")).toBe("yes");
  await rm(join(root, "executed"));
  await run([
    "--merge-reports",
    `--reporter=${reporter}`,
    "--reporter=json",
    "--outputFile.json=body.json",
  ]);
  await expect(readFile(join(root, "executed"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const report = z
    .object({
      version: z.literal(1),
      success: z.literal(true),
      files: z.array(
        z.object({
          name: z.string(),
          durationMs: z.number(),
          phases: z.record(z.string(), z.number()),
        }),
      ),
    })
    .parse(JSON.parse(await readFile(join(root, "test-timings.json"), "utf8")));
  expect(
    JSON.parse(await readFile(join(root, "test-timings.json"), "utf8")),
  ).toMatchObject({
    reason: "passed",
    unhandledErrors: 0,
    files: [{ state: "passed" }],
  });
  expect(report.files).toHaveLength(1);
  const file = report.files[0]!;
  const json = z
    .object({
      testResults: z.array(
        z.object({ startTime: z.number(), endTime: z.number() }),
      ),
    })
    .parse(JSON.parse(await readFile(join(root, "body.json"), "utf8")));
  const body = json.testResults[0]!;
  expect(
    file.phases.execution! - (body.endTime - body.startTime),
  ).toBeGreaterThan(100);
  expect(file.phases.imports).toBeGreaterThan(0);
  expect(file.phases.preparation).toBeGreaterThan(0);
  expect(file.durationMs).toBeCloseTo(
    Object.values(file.phases).reduce((sum, value) => sum + value, 0),
  );
  const partial = await executeTimingReport(root, {
    SHARD_RESULT: "skipped",
    SOURCE_REQUIRED: "true",
    SOURCE_RESULT: "success",
  });
  expect(partial.summary).toContain("Partial test diagnostics");
  expect(partial.summary).toContain("sample.test.js");
  await expectNoTimingHistory(root);
  await executeTimingReport(root);
  expect(
    parseTestDurations(
      await readFile(timingHistoryPath(root), "utf8"),
      root,
    )?.get("sample.test.js"),
  ).toBe(file.durationMs);

  await writeFile(
    join(root, "sample.test.js"),
    'it("fails", () => { throw new Error("fixture failure"); });',
  );
  await expect(run(["run", "--reporter=blob"])).rejects.toMatchObject({
    code: 1,
  });
  await expect(
    run(["--merge-reports", `--reporter=${reporter}`]),
  ).rejects.toMatchObject({ code: 1 });
  const failed = JSON.parse(
    await readFile(join(root, "test-timings.json"), "utf8"),
  ) as unknown;
  expect(failed).toMatchObject({
    version: 1,
    success: false,
    reason: "failed",
    unhandledErrors: 0,
    files: [{ state: "failed" }],
  });
  const failedRun = await executeTimingReport(root, {
    SHARD_RESULT: "failure",
    MERGE_RESULT: "failure",
  });
  expect(failedRun.summary).toContain("Failed test modules reported: 1.");
  expect(failedRun.summary).toContain('- "sample.test.js"');
  expect(failedRun.stdout).toContain("Failed test modules reported: 1.");
  expect(failedRun.stdout).toContain('- "sample.test.js"');
  await expect(executeTimingReport(root)).rejects.toMatchObject({ code: 1 });
  const rejectedSummary = await readFile(join(root, "summary.md"), "utf8");
  expect(rejectedSummary).toContain("## Merged test diagnostics");
  expect(rejectedSummary).toContain('- "sample.test.js"');
  expect(rejectedSummary).toContain("diagnostic only");
  await expectNoTimingHistory(root);
});

it("caps the failed file list and limits partial diagnostics to reported modules", async () => {
  const root = await createTestTempDirectory("rea-ci-failed-sample-");
  await writeTimingReport(root, {
    version: 1,
    success: false,
    unhandledErrors: 2,
    files: [
      ...Array.from({ length: 21 }, (_, index) => ({
        name: `tests/z${String(20 - index).padStart(2, "0")}.test.ts`,
        durationMs: 1,
        state: "failed",
      })),
      { name: "tests/<tag>.test.ts", durationMs: 1, state: "failed" },
      { name: "tests/passed.test.ts", durationMs: 1, state: "passed" },
    ],
  });
  const { summary, stdout } = await executeTimingReport(root, {
    SHARD_RESULT: "skipped",
    SOURCE_REQUIRED: "true",
    SOURCE_RESULT: "failure",
    MERGE_RESULT: "failure",
  });
  expect(summary).toContain("Partial test diagnostics");
  expect(summary).toContain(
    '```text\nFailed test modules reported: 22.\n- "tests/<tag>.test.ts"',
  );
  expect(stdout).toContain("Failed test modules reported: 22.");
  expect(stdout).toContain('- "tests/<tag>.test.ts"');
  expect(stdout).toContain('- "tests/z18.test.ts"');
  expect(stdout).not.toContain("z19.test.ts");
  expect(stdout).not.toContain("passed.test.ts");
  expect(stdout).toContain("2 more in the test report.");
  expect(stdout).toContain("Unhandled Vitest errors reported: 2.");
});

it("compares a frozen prediction with partial failing reports without changing their outcome", async () => {
  const root = await createTestTempDirectory("rea-ci-selection-shadow-");
  await workflowGit(root, ["init"]);
  const names = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"];
  await mkdir(join(root, "src"));
  for (const name of names) await writeFile(join(root, name), "");
  await workflowGit(root, ["add", "src"]);
  const sha = "a".repeat(40);
  const directory = join(root, ".cache/ci-test-shadow");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "test-selection-shadow.json");
  await writeFile(
    path,
    JSON.stringify({ version: 1, sha, files: names.slice(0, 2) }),
  );
  await writeTimingReport(root, {
    version: 1,
    success: false,
    files: [names[0], names[2]].map((name) => ({
      name,
      state: "failed",
      durationMs: 25,
    })),
  });
  const env = {
    CI_VERIFY_TEST_INVENTORY: "true",
    CI_COMPARE_TEST_SHADOW: "true",
    GITHUB_SHA: sha,
    SHARD_RESULT: "failure",
    MERGE_RESULT: "failure",
  };
  await executeTimingReport(root, env);
  expect(
    JSON.parse(
      await readFile(join(root, "test-selection-comparison.json"), "utf8"),
    ),
  ).toMatchObject({
    sha,
    candidates: 2,
    observedCandidates: 1,
    reportedFiles: 2,
    completeInventory: false,
    capturedFailures: [names[0]],
    missedFailures: [names[2]],
    candidateReportedDurationMs: 25,
    totalReportedDurationMs: 50,
  });
  expect(
    (await executeTimingReport(root, { ...env, GITHUB_SHA: "b".repeat(40) }))
      .summary,
  ).toContain("prediction unavailable");
  await expect(
    readFile(join(root, "test-selection-comparison.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("verifies exactly the selected subset and never publishes it as timing history", async () => {
  const root = await createTestTempDirectory("rea-ci-selection-report-");
  await workflowGit(root, ["init"]);
  const paths = [
    "src/a.test.ts",
    "tests/b.test.ts",
    "tests/unselected.test.ts",
  ];
  for (const path of paths) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), "// fixture\n");
  }
  await workflowGit(root, ["add", "src", "tests"]);
  const selection = {
    version: 3,
    mode: "selected",
    reason: "Affected tests: 2 changed",
    files: ["src/a.test.ts", "tests/b.test.ts"],
    shards: 2,
  };
  const report = await inventoryReport(root);
  const run = async (names: readonly string[], plan: unknown = selection) => {
    await writeTimingReport(root, {
      version: 1,
      success: true,
      files: names.map((name) => ({ name, durationMs: 1, state: "passed" })),
    });
    return report(JSON.stringify(plan));
  };
  const passed = await run(["src/a.test.ts", "tests/b.test.ts"]);
  expect(passed.summary).toContain("Portable tests: 2 selected files.");
  expect(passed.summary).toContain("is not a successful timing baseline");
  expect(passed.summary).not.toContain("Successful timing history");
  await expectNoTimingHistory(root);
  for (const names of [
    ["src/a.test.ts"],
    ["src/a.test.ts", "tests/b.test.ts", "tests/unselected.test.ts"],
    ["src/a.test.ts", "src/a.test.ts", "tests/b.test.ts"],
  ])
    await expect(run(names)).rejects.toMatchObject({
      stderr: expect.stringContaining("Incomplete selected test inventory"),
    });
  const full = { version: 3, mode: "full", reason: "Shared" };
  await expect(
    run(["src/a.test.ts", "tests/b.test.ts"], full),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("Incomplete portable test inventory"),
  });
  await run(paths, full);
  await expect(readFile(timingHistoryPath(root), "utf8")).resolves.toContain(
    "tests/unselected.test.ts",
  );
  for (const plan of [
    { ...selection, version: 2 },
    { ...selection, files: [] },
    { ...selection, files: ["../escape.test.ts"] },
    { ...selection, files: ["src/a.test.ts", "src/a.test.ts"] },
    { ...selection, shards: 3 },
    { ...full, files: ["src/a.test.ts"] },
  ])
    await expect(run(["src/a.test.ts"], plan)).rejects.toMatchObject({
      stderr: expect.stringContaining("Invalid portable test selection plan"),
    });
});

it("requires executed Python analysis-efficiency cases while allowing optional skips", async () => {
  const root = await createTestTempDirectory("rea-python-analysis-inventory-");
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(
    join(root, "scripts", "run-python-tests.py"),
    await readFile(
      new URL("../../../scripts/run-python-tests.py", import.meta.url),
    ),
  );
  const passing =
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): pass\n";
  for (const family of ["mitmproxy", "native", "pwndbg"]) {
    await mkdir(join(root, "bridge", family), { recursive: true });
    await writeFile(join(root, "bridge", family, "test_case.py"), passing);
  }
  const directory = join(root, "tests", "support", "analysis-efficiency");
  await mkdir(directory, { recursive: true });
  await mkdir(join(directory, "test_archive-old.py"));
  const testFile = join(directory, "test_example.py");
  const run = () =>
    execute("python3", ["scripts/run-python-tests.py"], { cwd: root });

  await writeFile(join(root, "checkout_support.py"), "VALUE = 42\n");
  await writeFile(
    testFile,
    "import unittest\nfrom checkout_support import VALUE\nclass Example(unittest.TestCase):\n def test_case(self): self.assertEqual(VALUE, 42)\n",
  );
  expect((await run()).stderr).toContain("OK");

  for (const content of [
    "# A present file can contain no tests.\n",
    "import unittest\nclass Example(unittest.TestCase):\n @unittest.skip('unavailable')\n def test_case(self): pass\n",
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x): self.skipTest('unavailable')\n",
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  with self.subTest(outer=1):\n   with self.subTest(inner=2): self.skipTest('unavailable')\n",
  ]) {
    await writeFile(testFile, content);
    await expect(run()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        '"code": "no_executed_analysis_efficiency_tests"',
      ),
    });
  }
  for (const content of [
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): pass\n @unittest.skip('optional')\n def test_skipped(self): pass\n",
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x):\n    if x == 0: self.skipTest('optional')\n    self.assertEqual(x, 1)\n",
  ]) {
    await writeFile(testFile, content);
    expect((await run()).stderr).toContain("skipped 'optional'");
  }
  await writeFile(
    testFile,
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  with self.subTest(value=1): self.fail('subtest failed')\n",
  );
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("subtest failed"),
  });

  await writeFile(testFile, passing);
  await writeFile(
    join(directory, "test_example-case.py"),
    passing.replace("pass", "self.fail('missed test')"),
  );
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /undiscoverable_analysis_efficiency_tests.*test_example-case\.py.*unittest discovery.*underscores/u,
    ),
  });
});

it("requires executed Python cases in every bridge family", async () => {
  const root = await createTestTempDirectory("rea-python-inventory-");
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "bridge", "example"), { recursive: true });
  await mkdir(join(root, "tests", "support", "analysis-efficiency"), {
    recursive: true,
  });
  await writeFile(
    join(root, "scripts", "run-python-tests.py"),
    await readFile(
      new URL("../../../scripts/run-python-tests.py", import.meta.url),
    ),
  );
  const passing =
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): pass\n";
  for (const family of ["mitmproxy", "native", "pwndbg"]) {
    await mkdir(join(root, "bridge", family), { recursive: true });
    await writeFile(join(root, "bridge", family, "capture.py"), "VALUE = 1\n");
    await writeFile(join(root, "bridge", family, "test_case.py"), passing);
  }
  await writeFile(join(root, "bridge", "example", "test_first.py"), passing);
  await writeFile(
    join(root, "tests", "support", "analysis-efficiency", "test_example.py"),
    passing,
  );
  const command = ["scripts/run-python-tests.py"];
  const discovered = await execute("python3", command, { cwd: root });
  expect(discovered.stderr).toContain("bridge.mitmproxy.test_case");
  expect(discovered.stderr).toContain("bridge.native.test_case");
  expect(discovered.stderr).toContain("bridge.pwndbg.test_case");
  expect(discovered.stderr).toContain("OK");
  const native = join(root, "bridge", "native", "test_case.py");
  for (const content of [
    "# A present file can contain no tests.\n",
    "import unittest\nclass Example(unittest.TestCase):\n @unittest.skip('unavailable')\n def test_case(self): pass\n",
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x): self.skipTest('unavailable')\n",
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  with self.subTest(outer=1):\n   with self.subTest(inner=2): self.skipTest('unavailable')\n",
  ]) {
    await writeFile(native, content);
    await expect(
      execute("python3", command, { cwd: root }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('"code": "no_executed_bridge_tests"'),
    });
  }
  await writeFile(
    native,
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): pass\n @unittest.skip('optional')\n def test_skipped(self): pass\n",
  );
  expect((await execute("python3", command, { cwd: root })).stderr).toContain(
    "skipped 'optional'",
  );
  await writeFile(
    native,
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x):\n    if x == 0: self.skipTest('optional')\n    self.assertEqual(x, 1)\n",
  );
  expect((await execute("python3", command, { cwd: root })).stderr).toContain(
    "skipped 'optional'",
  );
  await writeFile(
    native,
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self):\n  with self.subTest(value=1): self.fail('subtest failed')\n",
  );
  await expect(
    execute("python3", command, { cwd: root }),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("subtest failed"),
  });
  await writeFile(native, passing);
  await writeFile(
    join(root, "bridge", "example", "test_second.py"),
    "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): self.fail('new test executed')\n",
  );
  await expect(
    execute("python3", command, { cwd: root }),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new test executed"),
  });
  await rm(join(root, "bridge", "mitmproxy", "test_case.py"));
  const missingFamily = await execute("python3", command, { cwd: root }).then(
    () => undefined,
    (error: { code?: unknown; stderr?: unknown }) => error,
  );
  expect(missingFamily).toMatchObject({ code: 1 });
  expect(
    JSON.parse(String(missingFamily?.stderr).trim().split("\n").at(-1)!),
  ).toEqual({
    code: "missing_bridge_family",
    families: ["mitmproxy"],
  });
});

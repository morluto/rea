import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it, vi } from "vitest";
import { z } from "zod";

import { parseTestDurations } from "../../ciTestSequencer.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";
import {
  gateOutputs,
  runRequiredGate,
  sparseCheckoutFiles,
  workflowGit,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  readWorkflow,
  stepConditionValue,
  stepsSchema,
  workflowCheckoutRules,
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
  [program, ...args]: [string, ...string[]] = [
    process.execPath,
    fileURLToPath(script),
  ],
) => {
  const summary = join(root, "summary.md");
  await writeFile(summary, "");
  const output = await execute(program, args, {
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

const shardJob = z.object({
  steps: stepsSchema,
  outputs: z.object({ reported: z.string() }),
});

const workflow = async () =>
  z
    .object({
      jobs: z.object({
        test: z.object({
          "runs-on": z.string(),
          steps: stepsSchema,
          env: z.object({
            SHARD_RESULT: z.string(),
            REPORT_READY: z.string(),
            SUITE_PASSED: z.string(),
            SELECTED_PASSED: z.string(),
          }),
        }),
        "test-source": z.object({ steps: stepsSchema }),
        "test-shard": shardJob,
        "test-shard-source": shardJob,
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
    ["fast", "selected", "test-shard-source", false],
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

it("merges one passing selected shard locally on both Linux architectures", async () => {
  const { "test-shard": shard, test } = await workflow();
  const merge = shard.steps.find((step) =>
    step.run?.includes("--merge-reports"),
  );
  const fast = test.steps.find((step) => step.run?.includes("--merge-reports"));
  expect(merge?.run).toBe(fast?.run);
  expect(merge?.env).toEqual(fast?.env);
  const report = shard.steps.find(isTestReport);
  expect(report?.env).toMatchObject({
    CI_VERIFY_TEST_INVENTORY: "true",
    CI_TEST_SELECTION: "${{ needs.changes.outputs.test_selection }}",
    CI_APPLE_SELECTED: test.steps.find(isTestReport)?.env?.CI_APPLE_SELECTED,
    CI_WINDOWS_SELECTED:
      test.steps.find(isTestReport)?.env?.CI_WINDOWS_SELECTED,
  });
  const upload = shard.steps.find((step) => step.with?.name === "test-results");
  for (const [outcome, slot, count, arch, windows, shadow, eligible] of [
    ["success", "1/1", 1, "ARM64", "false", "", true],
    ["failure", "1/1", 1, "ARM64", "false", "", false],
    ["skipped", "1/1", 1, "ARM64", "false", "", false],
    ["success", "1/2", 2, "ARM64", "false", "", false],
    ["success", "1/1", 2, "ARM64", "false", "", false],
    ["success", "1/1", 1, "X64", "false", "", true],
    ["success", "1/1", 1, "X64", "true", "", true],
    ["success", "1/2", 2, "X64", "false", "", false],
    ["success", "1/1", 1, "ARM64", "true", "", true],
    ["success", "1/1", 1, "ARM64", "", "", false],
    ["success", "1/1", 1, "ARM64", "false", "123", false],
  ] as const) {
    expect(
      stepConditionValue(merge?.if, {
        steps: { selected: { outcome } },
        matrix: { shard: slot },
        strategy: { "job-total": count },
        runner: { arch },
        needs: {
          build: { outputs: { windows_curated: windows } },
          changes: { outputs: { test_shadow_id: shadow } },
        },
      }),
    ).toBe(eligible);
  }
  for (const [merged, verified, ready, publish] of [
    ["success", "success", "true", true],
    ["success", "success", "", false],
    ["success", "failure", "true", false],
    ["failure", "skipped", "", false],
    ["skipped", "skipped", "", false],
  ] as const) {
    const steps = {
      single_merge: { outcome: merged },
      single_inventory: { outcome: verified, outputs: { ready } },
    };
    expect(stepConditionValue(report?.if, { steps })).toBe(
      merged === "success",
    );
    expect(stepConditionValue(upload?.if, { steps })).toBe(publish);
  }
});

it("requires complete reports and no pending Windows files before publishing a single shard", async () => {
  const step = (await workflow())["test-shard"].steps.find(isTestReport);
  const command = z.string().parse(step?.run);
  const root = await createTestTempDirectory("rea-ci-single-report-");
  const directory = join(root, "scripts/ci");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "test-report.mjs"),
    `import ${JSON.stringify(script.href)};\n`,
  );
  const name = "tests/selected.test.ts";
  await writeTimingReport(root, {
    version: 1,
    success: true,
    files: [{ name, durationMs: 1, state: "passed" }],
  });
  const output = join(root, "step-output");
  const check = async () => {
    await writeFile(output, "");
    return executeTimingReport(
      root,
      {
        GITHUB_OUTPUT: output,
        CI_WINDOWS_SELECTED: "true",
        CI_VERIFY_TEST_INVENTORY: "true",
        CI_TEST_SELECTION: JSON.stringify({
          version: 3,
          mode: "selected",
          reason: "Changed test",
          files: [name],
          shards: 1,
        }),
      },
      ["bash", "-e", "-c", command],
    );
  };
  const reports = [
    [join(root, "test-results.xml"), "<testsuites/>"],
    [join(root, "test-results.json"), "{}"],
  ] as const;
  for (const [path, content] of reports) await writeFile(path, content);
  await expect(check()).resolves.toMatchObject({ stderr: "" });
  expect(await readFile(output, "utf8")).toBe("ready=true\n");
  for (const [path, content] of reports) {
    await rm(path);
    await expect(check(), path).rejects.toMatchObject({ code: 1, stderr: "" });
    await writeFile(path, "");
    await expect(check(), path).rejects.toMatchObject({ code: 1, stderr: "" });
    await writeFile(path, content);
  }
  await mkdir(join(root, "tests"));
  await writeFile(
    join(root, name),
    'it.skipIf(process.platform !== "win32")("Windows", () => {});',
  );
  await writeTimingReport(root, {
    version: 1,
    success: true,
    files: [{ name, durationMs: 1, state: "skipped" }],
  });
  await check();
  expect(await readFile(output, "utf8")).toBe("");
  expect(
    JSON.parse(
      await readFile(join(root, ".cache/ci-windows-test-files.json"), "utf8"),
    ),
  ).toEqual([name]);
  await writeTimingReport(root, { version: 1, success: true, files: [] });
  await expect(check()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No portable test modules were reported"),
  });
});

it("merges a source selection only when it needs no build inventory", async () => {
  const { "test-shard-source": source, "test-shard": built } = await workflow();
  const merge = source.steps.find((step) =>
    step.run?.includes("--merge-reports"),
  );
  expect(merge?.run).toBe(
    built.steps.find((step) => step.run?.includes("--merge-reports"))?.run,
  );
  expect(source.steps.find(isTestReport)?.run).toBe(
    built.steps.find(isTestReport)?.run,
  );
  expect(source.steps.find(isTestReport)?.env).toMatchObject({
    CI_VERIFY_TEST_INVENTORY: "true",
    CI_TEST_SELECTION: "${{ needs.changes.outputs.test_selection }}",
    CI_APPLE_SELECTED: "false",
    CI_WINDOWS_SELECTED: "false",
  });
  for (const step of built.steps.filter(
    (step) =>
      step.run?.includes("test-group.mjs selected") ||
      step.with?.name === "test-results",
  ))
    expect(source.steps).toContainEqual(step);
  const outputs = {
    apple: "false",
    package: "false",
    windows_test_candidates: "",
    test_shadow_id: "",
  };
  const eligible = (changes: Partial<typeof outputs>) =>
    stepConditionValue(merge?.if, {
      steps: { selected: { outcome: "success" } },
      matrix: { shard: "1/1" },
      strategy: { "job-total": 1 },
      needs: { changes: { outputs: { ...outputs, ...changes } } },
    });
  expect(eligible({})).toBe(true);
  expect(eligible({ apple: "true" })).toBe(false);
  expect(eligible({ package: "true" })).toBe(false);
  expect(eligible({ windows_test_candidates: "candidates" })).toBe(false);
  expect(eligible({ test_shadow_id: "123" })).toBe(false);
});

it.for(["test-shard", "test-shard-source"] as const)(
  "requires a published report and a passing %s before skipping report setup",
  async (test_shard_job) => {
    const { [test_shard_job]: shard, test } = await workflow();
    const setup = test.steps.filter(
      (step) =>
        step.uses?.startsWith("actions/checkout@") ||
        step.uses?.startsWith("actions/setup-node@") ||
        step.uses === "./.github/actions/npm-cache" ||
        step.name === "Run npm ci for portable reports" ||
        step.with?.pattern === "vitest-report-*" ||
        step.run?.includes("--merge-reports"),
    );
    expect(setup).toHaveLength(6);
    for (const [result, outcome, id, reuse] of [
      ["success", "success", "123", true],
      ["success", "success", "", false],
      ["success", "skipped", "", false],
      ["failure", "success", "123", false],
      ["failure", "failure", "", false],
    ] as const) {
      const reported = conditionValue(shard.outputs.reported, {
        steps: { single_results: { outcome, outputs: { "artifact-id": id } } },
      });
      const needs = {
        changes: { outputs: { code: "true", tier: "fast", test_shard_job } },
        [test_shard_job]: { result, outputs: { reported: String(reported) } },
      };
      const env = { REPORT_READY: needsValue(test.env.REPORT_READY, needs) };
      expect(needsValue(test["runs-on"], needs)).toBe(
        reuse ? "ubuntu-slim" : "ubuntu-24.04-arm",
      );
      for (const step of setup)
        expect(
          stepConditionValue(step.if, { needs, env, cancelled: () => false }),
        ).toBe(!reuse);
    }
  },
);

it.for([
  ["fast", "full", "success", "reader", "vitest"],
  ["fast", "full", "success", "hit", "vitest"],
  ["fast", "full", "success", "miss", "suite"],
  ["full", "full", "success", "hit", "suite"],
  ["fast", "selected", "success", "reader", "selected"],
  ["fast", "selected", "failure", "reader", "diagnostic"],
  ["fast", "full", "failure", "reader", "diagnostic"],
  ["full", "full", "failure", "hit", "diagnostic"],
] as const)(
  "installs report tools for %s %s shards after %s with cache %s",
  async ([tier, mode, shard, cache, scope]) => {
    const { steps, env } = (await workflow()).test;
    const install = steps.find(
      (step) => step.name === "Run npm ci for portable reports",
    );
    const needs = {
      changes: {
        outputs: { tier, test_mode: mode, test_shard_job: "shard" },
      },
      shard: { result: shard },
      "test-source": { result: mode === "full" ? "success" : "skipped" },
    };
    const suite = needsValue(env.SUITE_PASSED, needs);
    const vitestOnly = conditionValue(install?.env?.VITEST_ONLY, {
      needs,
      env: { SUITE_PASSED: suite },
      steps: {
        "npm-cache": {
          outputs: {
            "can-save": String(cache !== "reader"),
            "cache-hit": String(cache === "hit"),
          },
        },
      },
    });
    const reporting = conditionValue(install?.env?.REPORT_TOOLS, {
      needs,
      env: {
        SUITE_PASSED: suite,
        SELECTED_PASSED: needsValue(env.SELECTED_PASSED, needs),
      },
    });
    expect(
      steps.find((step) => step.uses === "./.github/actions/npm-cache")?.with?.[
        "reports-only"
      ],
    ).toBe(install?.env?.REPORT_TOOLS);
    const root = await createTestTempDirectory("rea-report-install-");
    const tools = {
      dependencies: {},
      devDependencies: {
        vitest: "2.0.0",
        "@vitest/coverage-v8": "2.0.0",
        "@vitest/istanbul-lib-report": "3.0.0",
      },
      engines: { node: ">=22" },
      overrides: { example: "4.0.0" },
    };
    const selected = {
      ...tools,
      dependencies: {
        "@babel/parser": "8.0.0",
        "@babel/types": "8.1.0",
      },
      devDependencies: {
        vitest: tools.devDependencies.vitest,
        "@babel/traverse": "8.2.0",
      },
    };
    const manifest = {
      ...tools,
      dependencies: {
        ...selected.dependencies,
        zod: "1.0.0",
        runtime: "5.0.0",
      },
      devDependencies: {
        ...tools.devDependencies,
        ...selected.devDependencies,
        compiler: "6.0.0",
      },
      optionalDependencies: { native: "7.0.0" },
    };
    const source = JSON.stringify(manifest);
    await writeFile(join(root, "package.json"), source);
    await writeFile(join(root, ".npmrc"), "engine-strict=true");
    await writeFile(join(root, "package-lock.json"), "locked");
    await execute(
      "bash",
      [
        "-e",
        "-c",
        `
      npm() {
        test "$*" = ci
        mkdir node_modules
        cp package.json package-lock.json .npmrc node_modules/
      }
      ${z.string().parse(install?.run)}
    `,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          SUITE_PASSED: suite,
          REPORT_TOOLS: String(reporting),
          VITEST_ONLY: String(vitestOnly),
        },
      },
    );
    const installed = (name: string) =>
      readFile(join(root, "node_modules", name), "utf8");
    expect(JSON.parse(await installed("package.json"))).toEqual(
      {
        vitest: {
          ...tools,
          devDependencies: { vitest: tools.devDependencies.vitest },
        },
        suite: tools,
        selected,
        diagnostic: manifest,
      }[scope],
    );
    expect(await installed("package-lock.json")).toBe("locked");
    expect(await installed(".npmrc")).toBe("engine-strict=true");
    expect(await readFile(join(root, "package.json"), "utf8")).toBe(source);
  },
);

it("keeps coverage and selected test sources while retaining complete failure diagnostics", async () => {
  const { steps, env } = (await workflow()).test;
  const install = steps.find(
    (step) => step.name === "Run npm ci for portable reports",
  );
  expect(install?.env).toMatchObject({
    npm_config_ignore_scripts: "true",
    UV_THREADPOOL_SIZE: "1",
  });
  expect(install).not.toHaveProperty("env.npm_config_audit");
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  )?.with;
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  const paths = z.string().parse(checkout?.["sparse-checkout"]);
  const required = [
    ".github/actions/npm-cache/action.yml",
    ".npmrc",
    ".nvmrc",
    "package.json",
    "package-lock.json",
    "scripts/ci/coverage-files-reporter.mjs",
    "scripts/ci/coverage-merge-provider.mjs",
    "scripts/ci/test-plan.mjs",
    "scripts/ci/test-report.mjs",
    "scripts/lib/cli-process-environment.mjs",
    "scripts/lib/test-projects.mjs",
    "scripts/verify/source-tokens.mjs",
    "src/cli.ts",
    "src/kernel/isRecord.ts",
    "tests/ciTestSequencer.ts",
    "tests/support/testDeadlines.ts",
    "vitest.config.ts",
  ];
  const fastTests = ["src/config.test.ts", "src/kernel/isRecord.test.ts"];
  const selected = [
    "src/cli/main.test.ts",
    "tests/evaluation/example.test.ts",
    "tests/support/helper.test.ts",
  ];
  const checkoutRules = JSON.stringify(
    ["!/src/*/", "!/tests/*/", ...selected.map((path) => `/${path}`)].join(
      "\n",
    ),
  );
  const broadInputs = ["CHANGELOG.md", ".github/workflows/ci.yml"];
  const diagnostics = [
    "tests/support/process/processFixture.ts",
    "scripts/lib/advertised-catalog.mjs",
    "scripts/verify/advertised-schemas/engines.py",
    "src/cli/unselected.test.ts",
    "tests/evaluation/other.test.ts",
  ];
  expect(await readWorkflow()).toMatchObject({
    jobs: {
      changes: {
        outputs: {
          test_report_checkout:
            "${{ steps.plan.outputs.test_report_checkout }}",
        },
      },
    },
  });
  const rules = new Map<string, string>();
  for (const [
    tier,
    mode,
    source,
    shard,
    scope,
    checkoutOutput = checkoutRules,
  ] of [
    ["fast", "full", "success", "success", "fast"],
    ["full", "full", "skipped", "success", "full"],
    ["full", "full", "skipped", "failure", "diagnostics"],
    ["full", "full", "skipped", "cancelled", "diagnostics"],
    ["fast", "selected", "skipped", "success", "selected"],
    ["fast", "selected", "skipped", "success", "diagnostics", ""],
    ["fast", "selected", "skipped", "failure", "diagnostics"],
    ["fast", "selected", "success", "success", "diagnostics"],
    ["fast", "full", "failure", "success", "diagnostics"],
    ["fast", "full", "success", "failure", "diagnostics"],
  ] as const) {
    const job =
      tier === "fast" && mode === "full" ? "test-shard-broad" : "test-shard";
    const needs = {
      changes: {
        outputs: {
          tier,
          test_mode: mode,
          test_shard_job: job,
          test_report_checkout: checkoutOutput,
        },
      },
      "test-source": { result: source },
      [job]: { result: shard },
    };
    const context = {
      needs,
      env: {
        SUITE_PASSED: needsValue(env.SUITE_PASSED, needs),
        SELECTED_PASSED: needsValue(env.SELECTED_PASSED, needs),
      },
      fromJSON: JSON.parse,
    };
    const inputs = workflowCheckoutRules(paths, context);
    if (rules.has(scope)) {
      expect(inputs).toBe(rules.get(scope));
      continue;
    }
    rules.set(scope, inputs);
    const root = await createTestTempDirectory("rea-report-checkout-");
    const files = await sparseCheckoutFiles(root, inputs, [
      ...required,
      "src/cli/main.ts",
      ...fastTests,
      ...selected,
      ...broadInputs,
      ...diagnostics,
      "docs/README.md",
    ]);
    expect(files).toEqual(
      [
        ...required,
        ...(scope === "full" || scope === "diagnostics"
          ? ["src/cli/main.ts"]
          : []),
        ...(scope === "full" ? [] : fastTests),
        ...(scope === "selected" || scope === "diagnostics"
          ? [...broadInputs, ...selected]
          : []),
        ...(scope === "diagnostics" ? diagnostics : []),
      ].sort(),
    );
  }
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
    ["test-shard-source", ["selected"]],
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

it("sets ZIP compression by suite for shards and merged test results", async () => {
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
  const single = jobs["test-shard"].steps.find(
    (step) => step.with?.name === "test-results",
  );
  const compression = z.string().parse(shard?.with?.["compression-level"]);
  for (const step of [source, single, results])
    expect(step?.with?.["compression-level"]).toBe(compression);
  for (const [tier, test_mode, level] of [
    ["fast", "selected", 6],
    ["fast", "full", 4],
    ["full", "full", 2],
  ] as const) {
    const context = { needs: { changes: { outputs: { tier, test_mode } } } };
    expect(conditionValue(compression, context)).toBe(level);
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

it("keeps timing samples separate and sends one history file to test shards", async () => {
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
    expect(download.if).toBe(
      `fromJSON(steps.history.outputs.run-ids || '[]')[${index}] != null`,
    );
    expect(download.with?.["run-id"]).toBe(
      `\${{ fromJSON(steps.history.outputs.run-ids)[${index}] }}`,
    );
    if (index === 0) {
      const path = z.string().parse(download.with?.path);
      const destination = (mode: string) =>
        conditionValue(path, {
          needs: { changes: { outputs: { test_mode: mode } } },
        });
      expect(destination("full")).toBe(".cache/ci-test-samples");
      expect(destination("selected")).toBe(".cache/ci-test-history");
    } else {
      expect(download.with?.path).toBe(
        `.cache/ci-test-samples/previous-${index + 1}`,
      );
    }
  }
  const runtime = buildSteps.find(
    (step) => step.with?.name === "rea-test-runtime",
  );
  expect(runtime?.with?.path).toContain(
    ".cache/ci-test-history/test-results.json",
  );
  expect(runtime?.with?.path).not.toContain("previous-");
  expect(runtime?.with?.path).not.toContain("ci-test-samples");
});

it("reports invalid timing fields together and clears stale history", async () => {
  const root = await createTestTempDirectory("rea-ci-invalid-timings-");
  await mkdir(dirname(timingHistoryPath(root)), { recursive: true });
  await writeFile(timingHistoryPath(root), "stale");
  await writeTimingReport(root, {
    version: 2,
    success: "true",
    reason: null,
    unhandledErrors: Number.MAX_SAFE_INTEGER + 1,
    files: [
      { name: "", durationMs: -1 },
      { name: "second.test.ts", durationMs: "1", state: false },
    ],
  });
  const failure = await executeTimingReport(root).catch(
    (cause: unknown) => cause,
  );
  const { stderr } = z
    .object({ code: z.literal(1), stderr: z.string() })
    .parse(failure);
  for (const field of [
    "version",
    "success",
    "reason",
    "unhandledErrors",
    "files[0].name",
    "files[0].durationMs",
    "files[1].durationMs",
    "files[1].state",
  ])
    expect(stderr).toContain(field);
  await expectNoTimingHistory(root);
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
  await rm(join(root, "tests"), { recursive: true });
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

  const successful = { result: "success" };
  const verify = async (packageLane = "true", windowsCurated = "true") =>
    runRequiredGate(
      {
        changes: {
          ...successful,
          outputs: {
            ...(await gateOutputs(["code"])),
            package: packageLane,
            test_mode: "selected",
          },
        },
        build: { ...successful, outputs: { windows_curated: windowsCurated } },
        static: successful,
        "test-shard": successful,
        test: { ...successful, outputs: { windows_test_files: pending } },
        "windows-curated": successful,
      },
      { cwd: root, event: "pull_request" },
    );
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
    "build:cached",
    "check:ci:deep:tasks",
    "check:ci:fast:tasks",
    "knip:production",
    "lint:comments",
    "lint:typed",
    "test:ci:merge",
    "test:ci:shard:run",
    "test:fast",
    "test:focused",
    "test:prepare",
    "test:python",
    "verify:mutation-targets",
    "verify:package",
    "verify:test-discovery",
    "verify:windows-native:artifact",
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
  expect(scripts["check:ci:deep:job"]?.split(" && ")).toEqual([
    "node --run verify:mutation-targets",
    "node scripts/run-exclusive.mjs artifacts node --run check:ci:deep:tasks",
    "node --run verify:test-discovery",
    "node --run test:python",
    "node --run knip:production",
    "node --run lint:typed",
  ]);
  expect(scripts["check:ci:fast"]).toBe(
    "node scripts/run-exclusive.mjs artifacts node --run check:ci:fast:tasks",
  );
  expect(scripts["check:ci:fast:tasks"]).toBe(
    "node scripts/run-turbo.mjs run typecheck lint:checks verify:module-boundaries format:check",
  );
  expect(scripts.lint).toBe(
    "npm run lint:checks && npm run verify:module-boundaries",
  );
  expect(scripts["test:python"]).toBe("python3 scripts/run-python-tests.py");
  const downloadCache = jobs.python.steps.findIndex(
    (step) => step.uses === "./.github/actions/npm-cache",
  );
  const install = jobs.python.steps.findIndex((step) => step.run === "npm ci");
  const prepare = jobs.python.steps.findIndex(
    (step) => step.run === "node --run test:prepare",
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
      console.log("界abc".repeat(70_000));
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
  expect(reference.length).toBeGreaterThan(256 * 1024);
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
    "界abc".repeat(70_000),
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
    const [version, locations, hits] = report.split(":");
    expect(version).toBe("v20");
    const reframe = (frame: string) => {
      const encoded = zstdCompressSync(
        zstdDecompressSync(Buffer.from(frame, "base64")),
        { params: { [constants.ZSTD_c_checksumFlag]: 1 } },
      ).toString("base64");
      expect(encoded).not.toBe(frame);
      return encoded;
    };
    const alternate = reframe(locations!);
    return {
      report,
      locations,
      reframed: `v20:${alternate}:${hits}`,
      bothReframed: `v20:${alternate}:${reframe(hits!)}`,
    };
  };
  const second = files(1, 3, true);
  const builder = { lastStatement: 1, seen: { "s:1:0:1:1": 0 } };
  const original = second.fileCoverageFor("first.ts").toJSON();
  Object.assign(original, { meta: builder });
  const forward = shard(files(1, 2));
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
  const pair = [backward.reframed, forward.report];
  const frames = new Set(pair.map((report) => report.split(":")[1]));
  const locationReads = async (reports: string[]) => {
    const decode = vi.mocked(zstdDecompressSync).mockClear();
    await provider.mergeReports([...reports, moved.report]);
    return decode.mock.calls.filter(
      ([input]) =>
        Buffer.isBuffer(input) && frames.has(input.toString("base64")),
    ).length;
  };
  await provider.mergeReports([backward.report, forward.report, moved.report]);
  const reads = await locationReads(pair);
  expect(reads).toBeGreaterThan(0);
  expect(await locationReads([backward.bothReframed, forward.report])).toBe(
    reads,
  );
  expect(await locationReads([...pair, ...pair])).toBe(reads);
  const mergedPair = [{ 9: 33 }, { 1: 5, 2: 7 }];
  expect(results).toEqual([
    mergedPair,
    mergedPair,
    mergedPair,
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

const range = (
  line: number,
  column: number,
  endLine: number,
  endColumn: number | null,
) => ({ start: { line, column }, end: { line: endLine, column: endColumn } });
const absent = { start: {}, end: {} };
const open = range(3, 2, 4, null);
const finite = range(5, 0, 5, 7);
const maximum = Number.MAX_SAFE_INTEGER;
const branchRow = (
  loc: ReturnType<typeof range>,
  type: string,
  locations: readonly object[],
) => ({ loc, type, locations, line: loc.start.line });
const functionRow = (name: string, decl = finite, loc = decl) => ({
  name,
  decl,
  loc,
  line: loc.start.line,
});
const spanned = branchRow(range(3, 2, 5, null), "binary-expr", [
  range(3, 2, 3, 5),
  range(5, 4, 5, null),
]);

it.each([
  [
    "open, finite and wide ranges",
    151,
    [
      open,
      finite,
      range(5, 0, 5, 0),
      range(5, 0, 5, null),
      range(104, 99, 203, 99),
      range(204, 0, 204, 0),
      range(205, 100, 205, 0),
      range(206, 0, 306, 0),
      range(207, 0, 207, 100),
      range(208, 0, 208, -1),
      range(307, 99, 406, null),
      range(307, 99, 406, Infinity),
      range(407, 0, 407, null),
      range(408, 100, 408, null),
      range(409, 0, 509, null),
      range(1, 0, 1, 4),
    ],
    [],
    [],
  ],
  [
    "extreme lines",
    137,
    [
      range(maximum, 0, maximum, 1),
      range(-maximum, 0, -maximum, 1),
      range(maximum - 1, 0, maximum - 1, 1),
    ],
    [],
    [],
  ],
  [
    "function names, lines and annotations",
    726,
    [],
    [
      functionRow("named"),
      functionRow("(anonymous_1)"),
      functionRow("(anonymous_1)"),
      functionRow("(anonymous_03)"),
      { ...functionRow("(anonymous_4)"), skip: true },
      functionRow("(anonymous_5)", finite, open),
      { ...functionRow("moved"), line: 2 },
      ...Array.from({ length: 64 }, (_, i) =>
        functionRow(`(anonymous_${i + 7})`),
      ),
    ],
    [],
  ],
  [
    "branch arms, missing positions and annotations",
    408,
    [],
    [],
    [
      branchRow(open, "if", [open, absent]),
      branchRow(finite, "if", [finite, absent]),
      branchRow(finite, "if", [range(5, 0, 5, 6), absent]),
      branchRow(open, "if", [range(3, 2, 5, null), absent]),
      branchRow(open, "if", [range(3, 3, 4, null), absent]),
      branchRow(finite, "if", [finite, open]),
      branchRow(open, "binary-expr", [finite, absent]),
      branchRow(open, "cond-expr", [finite, absent]),
      branchRow(open, "custom", [finite, open]),
      branchRow(open, "if", [
        absent,
        { start: { line: 7 }, end: {} },
        { ...absent, skip: true },
        { ...open, skip: true },
      ]),
      { ...branchRow(open, "custom", [open]), skip: true },
    ],
  ],
  [
    "binary branches and their operands",
    572,
    [],
    [],
    [
      spanned,
      { ...spanned, locations: [range(3, 2, 3, 5), ...spanned.locations] },
      { ...spanned, loc: range(3, 1, 5, null) },
      { ...spanned, loc: range(3, 2, 5, 9) },
      { ...spanned, loc: range(3, 2, 6, null) },
      { ...spanned, loc: { ...spanned.loc, skip: true } },
      {
        ...spanned,
        loc: { ...spanned.loc, start: { ...spanned.loc.start, skip: true } },
      },
      { ...spanned, line: 4 },
      { ...spanned, skip: true },
      { ...spanned, type: "cond-expr" },
    ],
  ],
])(
  "round-trips coverage %s",
  async (_name, maximumSize, statements, functions, branches) => {
    const { packRanges, unpackRanges } =
      await import("../../../scripts/ci/coverage-ranges.mjs");
    const tables: unknown[][] = [statements, functions, branches].map(
      (rows) => [...rows],
    );
    const source = JSON.stringify([statements, functions, branches]);
    expect(packRanges(tables)).toBe(true);
    expect(JSON.stringify([statements, functions, branches])).toBe(source);
    const packed = JSON.stringify(tables);
    expect(packed.length).toBeLessThanOrEqual(maximumSize);
    const read = JSON.parse(packed) as unknown[][];
    expect(unpackRanges(read)).toBe(true);
    expect(JSON.stringify(read)).toBe(source);
  },
);

it("packs ranges with inherited fields but keeps own position annotations", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const inherited = range(5, 0, 5, 7);
  Object.setPrototypeOf(inherited.start, { skip: true });
  const annotated = { ...finite, end: { ...finite.end, skip: true } };
  const partial = { ...finite, start: { line: 5 } };
  Object.setPrototypeOf(partial.start, { column: 0 });
  const statements: unknown[] = [inherited, annotated, partial];
  const tables = [statements, [], []];
  expect(packRanges(tables)).toBe(true);
  expect(typeof statements[0]).toBe("number");
  expect(statements[1]).toEqual(annotated);
  expect(statements[2]).toBe(partial);
  expect(unpackRanges(tables)).toBe(true);
  expect(statements).toEqual([finite, annotated, partial]);
});

it("packs rows by their own enumerable fields in order", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const named = functionRow("named");
  Object.setPrototypeOf(named, { skip: true });
  const { line, ...partial } = spanned;
  Object.setPrototypeOf(partial, { line });
  const functions: unknown[] = [named];
  const branches: unknown[] = [partial, { line, ...partial }];
  const tables = [[], functions, branches];
  const original = JSON.stringify(tables);
  expect(packRanges(tables)).toBe(true);
  expect(Array.isArray(functions[0])).toBe(true);
  expect(branches[0]).not.toHaveProperty("line");
  expect(unpackRanges(tables)).toBe(true);
  expect(JSON.stringify(tables)).toBe(original);
});

it("restores omitted branch positions as separate objects", async () => {
  const { packRanges, unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  const rows = [branchRow(open, "if", [open, absent]), spanned];
  expect(packRanges([[], [], rows])).toBe(true);
  expect(unpackRanges([[], [], rows])).toBe(true);
  for (const { loc, locations } of rows)
    for (const arm of locations as (typeof open)[]) {
      expect(arm.start).not.toBe(loc.start);
      expect(arm.end).not.toBe(loc.end);
    }
});

it.each([
  [
    "ranges",
    0,
    [
      [],
      [1],
      [1, null],
      [1, 0, null],
      [maximum, 0, 1],
      [maximum, 0, 1, 1],
      [1, 2, 3, 4, 5],
      0,
      1.5,
      1_000_001,
      -2.5,
      -100_000_002,
      -Infinity,
      null,
    ],
  ],
  [
    "functions",
    1,
    [
      [1, 0],
      [1, finite],
      ["name", 1],
      [1, 1, 1],
    ],
  ],
  [
    "branches",
    2,
    [
      ...[-1, 3, 1.5, "0", null].map((code) => [1, 1, 1, code]),
      [1, 1, 0, 0],
      0,
      -1,
      1.5,
      1_000_001,
      [null],
      [[]],
      [[1]],
      [[1, 1]],
      [-1, 1],
      [1, -1],
      [[1, 0, 1]],
      ["if", [], [0, 0, 0, 1], 2],
    ],
  ],
] as const)("rejects malformed coverage %s", async (_name, table, rows) => {
  const { unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  for (const row of rows) {
    const tables: unknown[][] = [[], [], []];
    tables[table]!.push(structuredClone(row));
    expect(unpackRanges(tables), JSON.stringify(row)).toBe(false);
  }
});

it("rejects packed coverage lines past the largest safe integer", async () => {
  const { unpackRanges } =
    await import("../../../scripts/ci/coverage-ranges.mjs");
  for (const next of [
    101,
    10_001,
    -10_002,
    -1_000_002,
    [1, 0, 0, 1],
    [2, 0, -2, 1],
  ])
    expect(unpackRanges([[[maximum, 0], next], [], []])).toBe(false);
});

it("packs branch hit pairs without changing mixed rows", async () => {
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
  const withRows = (values: unknown[]) => {
    const counters = JSON.stringify({ "mixed.ts": [[], [], values] });
    return `v18:${locations}:${zstdCompressSync(counters).toString("base64")}`;
  };
  map.addFileCoverage("empty.ts");
  const grouped = new Reporter({});
  grouped.onCoverage(map);
  expect(grouped.coverage).toMatch(/^v20:/);
  const totals: unknown[] = [];
  provider.generateReports = async (merged) => {
    totals.push(merged.fileCoverageFor("mixed.ts").b);
  };
  const [single, many] = [reporter.coverage, grouped.coverage];
  await provider.mergeReports([single, single, single]);
  await provider.mergeReports([many, many, many]);
  await provider.mergeReports([many, single, many]);
  const expected = {
    0: [0, 12],
    1: [6],
    2: [9, 0],
    3: [15, 18, 21],
    4: [24, 27],
  };
  expect(totals).toEqual(Array(3).fill(expected));
  for (const invalid of [null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const malformed = withRows([0, 4, [2], 3, 0, [5, 6, invalid], 8, 9]);
    await expect(
      provider.mergeReports([single, single, malformed]),
    ).rejects.toThrow("Invalid coverage counters");
  }
  for (const invalid of [[1], [2, [3]], [null, 4], [5, 1.5]])
    await expect(provider.mergeReports([withRows(invalid)])).rejects.toThrow(
      "Invalid coverage counters",
    );
});

function mergeLocations() {
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } };
  const other = { start: { line: 2, column: 0 }, end: { line: 2, column: 4 } };
  const later = { start: { line: 1, column: 6 }, end: { line: 1, column: 8 } };
  return { loc, other, later };
}

function statementRangeCases(hits: number) {
  const { loc, other, later } = mergeLocations();
  const wider = { start: loc.start, end: later.end };
  return [
    [
      "duplicate-after-first.ts",
      [loc, later, other, later],
      [hits, 100, hits, hits],
    ],
    [
      "duplicate-after-line-reversal.ts",
      [loc, other, later, loc],
      [100, hits, hits, hits],
    ],
    [
      "duplicate-after-column-reversal.ts",
      [loc, later, loc],
      [100, hits, hits],
    ],
    ["shared-start.ts", [loc, wider, later], [hits, hits + 1, hits + 2]],
    ["repeated-end.ts", [loc, wider, wider], [hits, 100, hits]],
  ] as const;
}

it("matches Istanbul for repeated hits and files that need location merging", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  const { loc, other, later } = mergeLocations();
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
    for (const [path, ranges, counts] of statementRangeCases(hits))
      map.addFileCoverage({
        ...file,
        path,
        statementMap: Object.fromEntries(ranges.entries()),
        s: Object.fromEntries(counts.entries()),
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

it("keeps indexed coverage tied to sorted paths across reversed columns and shard orders", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const provider = await coverage.getProvider();
  const encode = (value: unknown) =>
    zstdCompressSync(JSON.stringify(value)).toString("base64");
  const paths = ["a.ts", "b.ts"];
  const empty = [[], []];
  const locations = encode([paths.toReversed(), [[201], [101]], empty, empty]);
  const shard = (order: number[]) => {
    const digest = hash("sha256", JSON.stringify(order.map((id) => paths[id])));
    const rows = [
      [[2], [], []],
      [[7], [], []],
    ];
    return `v20:${locations}:${encode([digest, order, rows])}`;
  };
  const forward = shard([0, 1]);
  const reverse = shard([1, 0]);
  const results: unknown[] = [];
  provider.generateReports = async (merged) => {
    results.push(
      paths.map((path) => merged.fileCoverageFor(path).getLineCoverage()),
    );
  };
  await provider.mergeReports([reverse, forward, reverse]);
  expect(results).toEqual([[{ 1: 16 }, { 2: 11 }]]);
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
  const valid = `v20:${locations}:${encode([digest, [0, 1], rows])}`;
  for (const data of [
    [digest, [0], rows],
    [digest, [0, 1], rows.slice(1)],
    [digest, [0, 0], rows],
    [digest, [1, 0], rows],
    [digest, [0, 2], rows],
    [digest, [0, "1"], rows],
    [hash("sha256", JSON.stringify(["a.ts", "c.ts"])), [0, 1], rows],
  ]) {
    const invalid = `v20:${locations}:${encode(data)}`;
    for (const reports of [[invalid], [valid, invalid]])
      await expect(provider.mergeReports(reports)).rejects.toThrow(
        "Mismatched coverage files",
      );
  }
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
  const encode = (value: unknown) =>
    zstdCompressSync(JSON.stringify(value)).toString("base64");
  const locations = encode({ "one.ts": {} });
  const hits = encode({ "other.ts": {} });
  for (const [report, message] of [
    [`v18:${locations}`, "Missing coverage counters"],
    [`v17:${locations}:${hits}`, "Unsupported coverage report version"],
    [locations, "Unsupported coverage report version"],
    [`v18:${locations}:${hits}`, "Mismatched coverage files"],
    [
      `v18:${locations}:${encode({ "one.ts": [[], {}, []] })}`,
      "Invalid coverage counters",
    ],
  ] as const)
    await expect(provider.mergeReports([report])).rejects.toThrow(message);
  for (const map of [
    [[], {}, []],
    ["one.ts", [], []],
    [1, [], [], []],
    [[[1, 0, null]], [], []],
  ])
    await expect(
      provider.mergeReports([`v18:${encode({ "one.ts": map })}:${hits}`]),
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
  ])
    await expect(
      provider.mergeReports([`v20:${encode(columns)}:${hits}`]),
    ).rejects.toThrow("Invalid coverage locations");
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
    new URL("../../../scripts/ci/test-blob-reporter.mjs", import.meta.url),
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
    'export default { test: { globals: true, fsModuleCache: false, coverage: { include: ["logic.js", "nested/logic.js", "nested/unused.js"] } } };',
  );
  await writeFile(
    join(root, "logic.js"),
    "export const sign = x => x > 0 ? 1 : -1;",
  );
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested/logic.js"), "export const answer = 42;");
  const unusedName = "unused".repeat(48_000);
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
  expect(info.length).toBeGreaterThan(256 * 1024);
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
  expect(page.length).toBeGreaterThan(256 * 1024);
  expect(page).toContain("東京🚀");
  const index = await readPage("index.html");
  expect(index).toContain("logic.js");
  const detail = await readPage("logic.js.html");
  const nestedIndex = await readPage("nested/index.html");
  const nestedDetail = await readPage("nested/logic.js.html");
  expect(nestedDetail).not.toBe(detail);
  await rm(join(root, "coverage"), { recursive: true });
  await expect(
    run([
      ...merge,
      "--coverage.reporter=text",
      `--coverage.reporter=${coverageFiles}`,
      "--coverage.reporter=text-summary",
      "--coverage.thresholds.functions=100",
    ]),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("threshold"),
  });
  expect(await readFile(summaryPath, "utf8")).toBe(summaryText);
  expect(await readFile(join(root, "coverage/lcov.info"), "utf8")).toBe(info);
  expect(await readPage("index.html")).toBe(index);
  expect(await readPage("logic.js.html")).toBe(detail);
  expect(await readPage("nested/index.html")).toBe(nestedIndex);
  expect(await readPage("nested/logic.js.html")).toBe(nestedDetail);
  expect(await readPage("nested/unused.js.html")).toBe(page);
});

it("recovers complete module costs from real blob reports without executing tests again", async () => {
  const root = await createTestTempDirectory("rea-ci-module-timing-");
  const config = join(root, "vitest.config.mjs");
  const sample = "tests/sample.test.ts";
  await mkdir(join(root, "tests"));
  await writeFile(
    config,
    `export default { test: { fsModuleCache: false, globals: true, include: ["${sample}"], maxWorkers: 1 } };`,
  );
  await writeFile(
    join(root, sample),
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
  const timings = join(root, "test-timings.json");
  const run = (args: string[], files = [sample]) =>
    execute(process.execPath, [vitest, ...args, "--config", config], {
      cwd: root,
      env: {
        ...process.env,
        CI_CURATED_WINDOWS_SELECTION: JSON.stringify({
          version: 3,
          mode: "selected",
          reason: "fixture",
          files,
          shards: 1,
        }),
      },
      timeout: runningTestDeadline(),
    });
  await run(["run", "--reporter=blob", `--reporter=${reporter}`]);
  expect(JSON.parse(await readFile(timings, "utf8"))).toMatchObject({
    selectionPassed: true,
  });
  await rm(timings);
  expect(await readFile(join(root, "executed"), "utf8")).toBe("yes");
  await rm(join(root, "executed"));
  await run(
    [
      "--merge-reports",
      `--reporter=${reporter}`,
      "--reporter=json",
      "--outputFile.json=body.json",
    ],
    [sample, "tests/missing.test.ts"],
  );
  await expect(readFile(join(root, "executed"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const merged = JSON.parse(await readFile(timings, "utf8")) as unknown;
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
    .parse(merged);
  expect(merged).toMatchObject({
    reason: "passed",
    selectionPassed: false,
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
  expect(partial.summary).toContain(sample);
  await expectNoTimingHistory(root);
  await executeTimingReport(root);
  expect(
    parseTestDurations(
      await readFile(timingHistoryPath(root), "utf8"),
      root,
    )?.get(sample),
  ).toBe(file.durationMs);

  await writeFile(
    join(root, sample),
    'it("fails", () => { throw new Error("fixture failure"); });',
  );
  await expect(run(["run", "--reporter=blob"])).rejects.toMatchObject({
    code: 1,
  });
  await expect(
    run(["--merge-reports", `--reporter=${reporter}`]),
  ).rejects.toMatchObject({ code: 1 });
  const failed = JSON.parse(await readFile(timings, "utf8")) as unknown;
  expect(failed).not.toHaveProperty("selectionPassed");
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
  expect(failedRun.summary).toContain(`- "${sample}"`);
  expect(failedRun.stdout).toContain("Failed test modules reported: 1.");
  expect(failedRun.stdout).toContain(`- "${sample}"`);
  await expect(executeTimingReport(root)).rejects.toMatchObject({ code: 1 });
  const rejectedSummary = await readFile(join(root, "summary.md"), "utf8");
  expect(rejectedSummary).toContain("## Merged test diagnostics");
  expect(rejectedSummary).toContain(`- "${sample}"`);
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

const PASSING_PYTHON =
  "import unittest\nclass Example(unittest.TestCase):\n def test_case(self): pass\n";
const pythonCase = (body: string) =>
  `import unittest\nclass Example(unittest.TestCase):\n${body}\n`;

async function pythonTestCheckout() {
  const root = await createTestTempDirectory("rea-python-inventory-");
  const script = "scripts/run-python-tests.py";
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await put(
    script,
    await readFile(new URL(`../../../${script}`, import.meta.url), "utf8"),
  );
  for (const path of [
    "bridge/mitmproxy/test_case.py",
    "bridge/native/test_case.py",
    "bridge/pwndbg/test_case.py",
    "tests/support/analysis-efficiency/test_example.py",
  ])
    await put(path, PASSING_PYTHON);
  const run = (...phase: string[]) =>
    execute("python3", [script, ...phase], { cwd: root });
  return { root, put, run };
}

it.each([
  [
    "--bridge",
    "bridge/native/test_case.py",
    '"code": "no_executed_bridge_tests"',
  ],
  [
    "--analysis-efficiency",
    "tests/support/analysis-efficiency/test_example.py",
    '"code": "no_executed_analysis_efficiency_tests"',
  ],
])(
  "requires an executed Python case and allows optional skips for %s",
  async (phase, path, refusal) => {
    const { put, run } = await pythonTestCheckout();
    for (const content of [
      "# A present file can contain no tests.\n",
      pythonCase(" @unittest.skip('unavailable')\n def test_case(self): pass"),
      pythonCase(
        " def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x): self.skipTest('unavailable')",
      ),
      pythonCase(
        " def test_case(self):\n  with self.subTest(outer=1):\n   with self.subTest(inner=2): self.skipTest('unavailable')",
      ),
    ]) {
      await put(path, content);
      await expect(run(phase)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(refusal),
      });
    }
    for (const content of [
      pythonCase(
        " def test_case(self): pass\n @unittest.skip('optional')\n def test_skipped(self): pass",
      ),
      pythonCase(
        " def test_case(self):\n  for x in range(2):\n   with self.subTest(x=x):\n    if x == 0: self.skipTest('optional')\n    self.assertEqual(x, 1)",
      ),
    ]) {
      await put(path, content);
      expect((await run(phase)).stderr).toContain("skipped 'optional'");
    }
    await put(
      path,
      pythonCase(
        " def test_case(self):\n  with self.subTest(value=1): self.fail('subtest failed')",
      ),
    );
    await expect(run(phase)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("subtest failed"),
    });
  },
);

it("runs every Python bridge and analysis-efficiency test and names the ones it cannot", async () => {
  const { root, put, run } = await pythonTestCheckout();
  await put("checkout_support.py", "VALUE = 42\n");
  await put(
    "tests/support/analysis-efficiency/test_example.py",
    "from checkout_support import VALUE\n" +
      pythonCase(" def test_imported(self): self.assertEqual(VALUE, 42)"),
  );
  await mkdir(join(root, "tests/support/analysis-efficiency/test_old-dir.py"));
  await put("bridge/native/capture.py", "raise SystemExit('not a test')\n");
  await put("bridge/example/test_first.py", PASSING_PYTHON);
  const { stderr } = await run();
  for (const name of [
    "bridge.example.test_first",
    "bridge.mitmproxy.test_case",
    "bridge.native.test_case",
    "bridge.pwndbg.test_case",
    "test_imported",
  ])
    expect(stderr).toContain(name);

  const failing = pythonCase(
    " def test_case(self): self.fail('new test executed')",
  );
  await put("bridge/example/test_second.py", failing);
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new test executed"),
  });
  await put("tests/support/analysis-efficiency/test_example-case.py", failing);
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /undiscoverable_analysis_efficiency_tests.*test_example-case\.py.*unittest discovery.*underscores/u,
    ),
  });
  await rm(join(root, "bridge/mitmproxy/test_case.py"));
  const missing = await run().catch((error: unknown) => error);
  expect(missing).toMatchObject({ code: 1 });
  expect(JSON.parse((missing as { stderr: string }).stderr)).toEqual({
    code: "missing_bridge_family",
    families: ["mitmproxy"],
  });
});

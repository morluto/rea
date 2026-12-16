import {
  executeWorkflowFixture,
  scopeFlags,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";
import { stepConditionValue } from "../../support/workflowSteps.js";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import {
  parseStaticTaskContext,
  recordStaticTaskContext,
} from "../../../scripts/ci/static-task-context.mjs";
import { testShards } from "../../../scripts/ci/test-selection.mjs";
import { npmInvocation } from "../../../scripts/lib/npm-invocation.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const workflow = async (filename = "ci.yml") =>
  z
    .object({
      jobs: z.record(
        z.string(),
        z
          .object({
            needs: z.union([z.string(), z.array(z.string())]).optional(),
            if: z.string().optional(),
            steps: z
              .array(
                z
                  .object({
                    run: z.string().optional(),
                    if: z.string().optional(),
                    uses: z.string().optional(),
                    with: z.record(z.string(), z.unknown()).optional(),
                    env: z.record(z.string(), z.string()).optional(),
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough(),
      ),
    })
    .parse(
      parse(
        await readFile(
          new URL(`../../../.github/workflows/${filename}`, import.meta.url),
          "utf8",
        ),
      ),
    ).jobs;

const evaluateCondition = (
  condition: string,
  context: Record<string, unknown>,
): boolean =>
  z
    .boolean()
    .parse(
      runInNewContext(
        condition.startsWith("${{") ? condition.slice(3, -2) : condition,
        context,
        { timeout: 1_000 },
      ),
    );

it("runs the isolated Electron Node tests after runtime preparation", async () => {
  const jobs = await workflow();
  const steps = jobs.build?.steps ?? [];
  const preparation = steps.findIndex(
    (step) => step.run === "npm run test:prepare",
  );
  const experiment = steps.findIndex(
    (step) =>
      step.run === "node --test experiments/electron-feature-path/*.test.mjs",
  );
  expect(preparation).toBeGreaterThanOrEqual(0);
  expect(experiment).toBeGreaterThan(preparation);
  expect(steps[experiment]?.if).toBeUndefined();
  expect(steps[experiment]?.["continue-on-error"]).toBeUndefined();
  expect(jobs.required?.needs).toContain("build");

  const flags = await scopeFlags();
  const context = Object.fromEntries(
    Object.keys(jobs).map((name) => [name, { result: "success" }]),
  );
  const changes = {
    result: "success",
    outputs: {
      ...Object.fromEntries(flags.map((flag) => [flag, "false"])),
      tier: "fast",
      test_mode: "full",
      code: "true",
    },
  };
  const required = fileURLToPath(
    new URL("../../../scripts/ci/required.mjs", import.meta.url),
  );
  for (const result of [
    "success",
    "failure",
    "cancelled",
    "skipped",
    "missing",
  ]) {
    const needs = { ...context, changes, build: { result } };
    if (result === "missing") Reflect.deleteProperty(needs, "build");
    const run = executeWorkflowFixture(process.execPath, [required], {
      env: {
        ...workflowFixtureEnvironment({ GITHUB_EVENT_NAME: "pull_request" }),
        CI_JOBS: JSON.stringify(needs),
        CI_QUALIFICATION_DIRECTORY: "",
      },
    });
    if (result === "success") {
      await expect(run).resolves.toMatchObject({ stderr: "" });
    } else {
      await expect(run).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("CI lanes did not pass: build"),
      });
    }
  }
});

it("fetches historical durations when portable tests can use them", async () => {
  const steps = (await workflow()).build!.steps!;
  const condition = z
    .string()
    .parse(steps.find((step) => step.id === "history")?.if);
  for (const [code, tier, mode, files, expected] of [
    ["true", "fast", "selected", ["a.test.ts"], false],
    ["true", "fast", "selected", ["a.test.ts", "b.test.ts"], true],
    ["true", "fast", "full", [], true],
    ["true", "full", "full", [], true],
    ["true", "warm", "full", [], false],
    ["false", "fast", "full", [], false],
  ] as const) {
    const selection = mode === "selected" ? { mode, files } : { mode };
    const outputs = {
      code,
      tier,
      test_mode: mode,
      test_selection: JSON.stringify(selection),
    };
    expect(
      evaluateCondition(condition, {
        needs: { changes: { outputs } },
        fromJSON: JSON.parse,
      }),
    ).toBe(expected);
  }
});

it("uploads the test runtime when portable tests or SQLite need it", async () => {
  const steps = (await workflow()).build!.steps!;
  const condition = z
    .string()
    .parse(steps.find((step) => step.with?.name === "rea-test-runtime")?.if);
  for (const [tier, code, sqlite, expected] of [
    ["fast", "false", "false", false],
    ["fast", "true", "false", true],
    ["fast", "false", "true", true],
    ["warm", "true", "false", false],
    ["full", "true", "true", true],
  ] as const) {
    expect(
      evaluateCondition(condition, {
        needs: { changes: { outputs: { tier, code, sqlite } } },
      }),
    ).toBe(expected);
  }
});

it("looks up a baseline only when main selection can use it", async () => {
  const steps = (await workflow()).changes!.steps!;
  const qualification = steps.findIndex((step) => step.id === "qualification");
  const baseline = steps.findIndex((step) => step.id === "baseline");
  const plan = steps.findIndex((step) => step.id === "plan");
  expect(qualification).toBeGreaterThanOrEqual(0);
  expect(baseline).toBeGreaterThan(qualification);
  expect(plan).toBeGreaterThan(baseline);
  const condition = z.string().parse(steps[baseline]?.if);
  const fast = "23 1,5,7,11,13,17,19,23 * * *";
  const full = "23 3 * * *";
  for (const [event, schedule, runFull, fullOnPush, sourceSha, expected] of [
    ["schedule", fast, "false", "", "", false],
    ["schedule", fast, "true", "", "", true],
    ["schedule", fast, "", "", "", true],
    ["schedule", full, "true", "", "", false],
    ["push", "", "", "true", "", true],
    ["push", "", "", "", "", false],
    ["push", "", "", "true", "caller-sha", false],
    ["pull_request", "", "", "", "", false],
  ] as const) {
    expect(
      evaluateCondition(condition, {
        github: { event_name: event, event: { schedule } },
        inputs: { source_sha: sourceSha },
        steps: { qualification: { outputs: { run_full: runFull } } },
        vars: { REA_CI_FULL_ON_PUSH: fullOnPush },
      }),
    ).toBe(expected);
  }
});

it.each(["fast", "full"] as const)(
  "requires coverage and both actual mutation preflights in %s qualification",
  async (tier) => {
    const jobs = await workflow();
    const steps = jobs["reverse-tools-quality"]?.steps ?? [];
    const commands = steps
      .filter(
        (step) =>
          step.if === undefined ||
          evaluateCondition(step.if, {
            needs: { changes: { outputs: { tier } } },
            cancelled: () => false,
            success: () => true,
            failure: () => false,
            always: () => true,
          }),
      )
      .flatMap((step) => step.run?.trim().split("\n") ?? [])
      .map((command) => command.trim());
    const mutationCommands = commands.filter(
      (command) => command.includes("mutation") || command.includes("stryker"),
    );
    expect(mutationCommands).toEqual([
      "npm run verify:mutation-targets",
      "npm run --ignore-scripts --if-present pretest:mutation:reverse-tools",
      "node scripts/prepare-reverse-tools-mutation.mjs",
      "npx --no-install stryker run stryker.config.mjs --dryRunOnly",
      "npx --no-install stryker run stryker.semantics.config.mjs --dryRunOnly",
      "npm run --ignore-scripts --if-present posttest:mutation:reverse-tools",
    ]);
    const guard = commands.indexOf("npm run verify:mutation-targets");
    const coverage = commands.indexOf("npm run test:coverage:reverse-tools");
    const preflight = commands.indexOf(
      "node scripts/prepare-reverse-tools-mutation.mjs",
    );
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(coverage).toBeGreaterThan(guard);
    expect(preflight).toBeGreaterThan(coverage);

    const flags = await scopeFlags();
    const context: Record<
      string,
      { result: string; outputs?: Record<string, string> }
    > = Object.fromEntries(
      Object.keys(jobs).map((name) => [name, { result: "success" }]),
    );
    context.changes = {
      result: "success",
      outputs: {
        ...Object.fromEntries(
          flags.map((flag) => [flag, tier === "full" ? "true" : "false"]),
        ),
        tier,
        test_mode: "full",
        code: "true",
        reverse_tools: "true",
      },
    };
    for (const result of [
      "success",
      "failure",
      "cancelled",
      "skipped",
      "missing",
    ]) {
      const needs = { ...context };
      if (result === "missing") delete needs["reverse-tools-quality"];
      else needs["reverse-tools-quality"] = { result };
      const execution = executeWorkflowFixture(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../../scripts/ci/required.mjs", import.meta.url),
          ),
        ],
        {
          env: {
            ...workflowFixtureEnvironment(),
            CI_JOBS: JSON.stringify(needs),
            CI_QUALIFICATION_DIRECTORY: "",
          },
        },
      );
      if (result === "success")
        await expect(execution).resolves.toMatchObject({ stderr: "" });
      else
        await expect(execution).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("reverse-tools-quality"),
        });
    }
  },
);

it("retains available quality diagnostics after failure without keeping canceled uploads alive", async () => {
  const steps = (await workflow())["reverse-tools-quality"]?.steps ?? [];
  const upload = steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const condition = z.string().parse(upload?.if);
  for (const cancelled of [false, true])
    expect(
      evaluateCondition(condition, {
        cancelled: () => cancelled,
        success: () => false,
        failure: () => true,
        always: () => true,
      }),
    ).toBe(!cancelled);
  const options = upload?.with ?? {};
  expect(z.string().parse(options.name)).toContain(
    "${{ needs.changes.outputs.tier }}",
  );
  expect(z.string().parse(options.name)).toContain("${{ github.run_attempt }}");
  expect(
    z
      .string()
      .parse(options.path)
      .trim()
      .split("\n")
      .map((path) => path.trim()),
  ).toEqual(
    expect.arrayContaining(["coverage/reverse-tools/", "reports/mutation/"]),
  );
  expect(options["retention-days"]).toBe(7);
  expect(options["if-no-files-found"]).toBe("warn");
});

it("runs workflow validation inside required static checks when selected", async () => {
  const jobs = await workflow();
  expect(jobs.workflows).toBeUndefined();
  const steps =
    jobs.static?.steps?.filter((step) => step.run?.includes("actionlint")) ??
    [];
  expect(steps).toHaveLength(1);
  const [validation] = steps;
  expect(validation?.["continue-on-error"] ?? false).toBe(false);

  const condition = z.string().parse(validation?.if);
  for (const [tier, code, workflows] of [
    ["fast", "false", "true"],
    ["fast", "true", "true"],
    ["fast", "true", "false"],
    ["fast", "false", "false"],
    ["full", "true", "true"],
    ["warm", "true", "false"],
  ] as const) {
    const outputs = { tier, code, workflows };
    expect(
      evaluateCondition(condition, { needs: { changes: { outputs } } }),
      JSON.stringify(outputs),
    ).toBe(workflows === "true");
  }
});

it("wires changed-file typed lint into fast Static checks", async () => {
  const jobs = await workflow();
  expect(jobs.changes?.outputs).toMatchObject({
    typed_lint_files: "${{ steps.plan.outputs.typed_lint_files }}",
  });
  const steps =
    jobs.static?.steps?.filter(
      (step) =>
        step.run?.trim() ===
        "node scripts/ci/static-check-report.mjs typed-lint-changed",
    ) ?? [];
  expect(steps).toHaveLength(1);
  const [lint] = steps;
  expect(lint?.env?.CI_TYPED_LINT_FILES).toBe(
    "${{ needs.changes.outputs.typed_lint_files }}",
  );
  expect(lint?.["continue-on-error"] ?? false).toBe(false);

  const condition = z.string().parse(lint?.if);
  const files = '["src/file.ts"]';
  for (const [tier, code, typedLintFiles, expected] of [
    ["fast", "true", files, true],
    // The planner emits JSON null to request full lint when the list is too large.
    ["fast", "true", "null", true],
    ["fast", "true", "[]", false],
    ["fast", "false", files, false],
    ["full", "true", files, false],
    ["warm", "true", files, false],
  ] as const) {
    const outputs = { tier, code, typed_lint_files: typedLintFiles };
    expect(
      evaluateCondition(condition, { needs: { changes: { outputs } } }),
      JSON.stringify(outputs),
    ).toBe(expected);
  }
});

it("starts source feedback before build and requires both groups without waiving missing jobs", async () => {
  const jobs = await workflow();
  expect(
    jobs.static?.steps?.find(
      (step) => step.run === "npm run ci:static-context",
    ),
  ).toMatchObject({
    "continue-on-error": true,
    env: { CI_STATIC_CONTEXT_SCRIPT: "check:ci:fast:tasks" },
  });
  expect(
    jobs["static-deep"]?.steps?.find(
      (step) => step.run === "npm run ci:static-context",
    ),
  ).toMatchObject({
    "continue-on-error": true,
    env: { CI_STATIC_CONTEXT_SCRIPT: "check:ci:deep:tasks" },
  });
  const deepUpload = jobs["static-deep"]?.steps?.find(
    (step) => step.name === "Upload complete deep static diagnostics",
  );
  expect(deepUpload?.if).toBe("always()");
  expect(deepUpload?.with?.name).toContain(
    "static-deep-check-reports-attempt-{0}",
  );
  const fastUpload = jobs.static?.steps?.find(
    (step) => step.name === "Upload complete static diagnostics",
  );
  expect(fastUpload?.with?.name).toContain("static-check-reports-attempt-{0}");
  expect(deepUpload?.with).toMatchObject({
    path: ".cache/static-checks/",
    "if-no-files-found": "ignore",
    "retention-days": 7,
  });
  const deepSteps = jobs["static-deep"]?.steps ?? [];
  const contextIndex = deepSteps.findIndex(
    (step) => step.run === "npm run ci:static-context",
  );
  const checkIndex = deepSteps.findIndex(
    (step) => step.run === "npm run check:ci:deep:job",
  );
  const uploadIndex = deepSteps.findIndex(
    (step) => step.name === "Upload complete deep static diagnostics",
  );
  expect(contextIndex).toBeGreaterThanOrEqual(0);
  expect(checkIndex).toBeGreaterThan(contextIndex);
  expect(uploadIndex).toBeGreaterThan(checkIndex);
  const sourceJob = jobs["test-source"];
  expect(sourceJob?.needs).toBe("changes");
  expect(jobs["test-shard"]?.needs).toEqual(["changes", "build"]);
  const sourceStep = sourceJob?.steps?.find(
    (step) =>
      step.run === "npm run test:fast -- --reporter=default --reporter=blob",
  );
  const minutes = z.number().int().positive();
  expect(minutes.parse(sourceJob?.["timeout-minutes"])).toBeGreaterThan(
    minutes.parse(sourceStep?.["timeout-minutes"]),
  );
  const required = fileURLToPath(
    new URL("../../../scripts/ci/required.mjs", import.meta.url),
  );
  const flags = await scopeFlags();
  for (const tier of ["fast", "full"]) {
    for (const result of [
      "success",
      "failure",
      "cancelled",
      "skipped",
      "missing",
    ]) {
      const needs = Object.fromEntries(
        Object.keys(jobs)
          .filter((name) => name !== "required")
          .map((name) => [name, { result: "success" }]),
      );
      const outputs = {
        ...Object.fromEntries(
          flags.map((flag) => [flag, tier === "full" ? "true" : "false"]),
        ),
        tier,
        test_mode: "full",
        code: "true",
      };
      const context: Record<
        string,
        { result: string; outputs?: Record<string, string> }
      > = { ...needs, changes: { result: "success", outputs } };
      if (result === "missing") delete context["test-source"];
      else context["test-source"] = { result };
      const run = executeWorkflowFixture(process.execPath, [required], {
        env: {
          ...workflowFixtureEnvironment(),
          CI_JOBS: JSON.stringify(context),
          CI_QUALIFICATION_DIRECTORY: "",
        },
      });
      if (
        result === "success" ||
        (tier === "full" && ["skipped", "missing"].includes(result))
      )
        await expect(run).resolves.toMatchObject({ stderr: "" });
      else
        await expect(run).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("test-source"),
        });
    }
  }
});

it("records the actual static task graph with explicit source identity and no ambient environment", async () => {
  const directory = await createTestTempDirectory("rea-ci-context-");
  const npm = npmInvocation(
    ["exec", "--offline", "--call", "node -p process.env.npm_execpath"],
    process.env,
  );
  const { stdout } = await executeWorkflowFixture(npm.command, npm.arguments);
  const npmCli = stdout.trim();
  const context = await recordStaticTaskContext({
    npmCli,
    outputDirectory: directory,
    script: "check:ci:fast:tasks",
  });
  const head = await executeWorkflowFixture("git", ["rev-parse", "HEAD"]);
  expect(context.sourceSha).toBe(head.stdout.trim());
  expect(context.taskHashes.lint).toMatch(/^[a-f0-9]{16}$/u);
  expect(context.taskHashes.typecheck).toMatch(/^[a-f0-9]{16}$/u);
  expect(context.taskHashes["format:check"]).toMatch(/^[a-f0-9]{16}$/u);
  expect(context.taskHashes).not.toHaveProperty("jscpd");
  expect(context.taskHashes).not.toHaveProperty("knip");
  const deep = await recordStaticTaskContext({
    npmCli,
    outputDirectory: `${directory}/deep`,
    script: "check:ci:deep:tasks",
  });
  expect(deep.taskHashes.jscpd).toMatch(/^[a-f0-9]{16}$/u);
  // Knip runs in the build job, after the workers it resolves exist.
  expect(deep.taskHashes).not.toHaveProperty("knip");
  // The Python producer suite later in the deep job imports the runtime.
  expect(deep.taskHashes.compile).toMatch(/^[a-f0-9]{16}$/u);
  expect(deep.taskHashes).not.toHaveProperty("lint");
  await expect(
    recordStaticTaskContext({
      outputDirectory: directory,
      script: "check:ci",
    }),
  ).rejects.toThrow("Static context script is not a known check");
  await expect(
    recordStaticTaskContext({
      outputDirectory: directory,
      script: "check:ci:fast",
    }),
  ).rejects.toThrow("Static context script is not a known check");
  expect(context).not.toHaveProperty("environmentVariables");
  expect(context).not.toHaveProperty("env");
  expect(
    JSON.parse(await readFile(`${directory}/static-task-context.json`, "utf8")),
  ).toEqual(context);
  for (const [invalid, path] of [
    [undefined, []],
    [{}, ["version"]],
    [{ ...context, sourceSha: "bad" }, ["sourceSha"]],
    [{ ...context, prHeadSha: "bad" }, ["prHeadSha"]],
    [{ ...context, taskHashes: { jscpd: "stale" } }, ["taskHashes", "jscpd"]],
  ] as const)
    expect(() => parseStaticTaskContext(invalid)).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([expect.objectContaining({ path })]),
      }),
    );
});

it("removes old static task context when recording the new graph fails", async () => {
  const directory = await createTestTempDirectory("rea-ci-stale-context-");
  const context = join(directory, "static-task-context.json");
  const failingNpm = join(directory, "npm.cjs");
  await writeFile(context, JSON.stringify({ sourceSha: "a".repeat(40) }));
  await writeFile(failingNpm, "process.exitCode = 2;");
  await expect(
    recordStaticTaskContext({ outputDirectory: directory, npmCli: failingNpm }),
  ).rejects.toMatchObject({ code: 2 });
  await expect(readFile(context, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("collects basic CI telemetry independently of optional failure attribution", async () => {
  const steps = (await workflow("ci-timings.yml")).report!.steps!;
  const command = (run: string) => {
    const matches = steps.filter((step) => step.run?.trim() === run);
    expect(matches, run).toHaveLength(1);
    return matches[0]!;
  };
  const upload = (name: string) => {
    const uploads = steps.filter(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.with?.name === name,
    );
    expect(uploads, name).toHaveLength(1);
    expect(uploads[0]?.with?.overwrite, name).toBe(true);
    return uploads[0]!;
  };
  const install = command("npm ci --omit=dev --ignore-scripts");
  const report = command("node scripts/ci/failure-report.mjs");
  const diagnostics = upload("ci-health-diagnostics");
  const batch = command("node scripts/ci/job-timings-batch.mjs");
  const health = command("node scripts/ci/pr-ci-health.mjs");
  expect(steps.indexOf(upload("ci-job-timings-batch"))).toBeGreaterThan(
    steps.indexOf(batch),
  );
  for (const prior of [batch, health])
    expect(steps.indexOf(install)).toBeGreaterThan(steps.indexOf(prior));
  expect(steps.indexOf(report)).toBeGreaterThan(steps.indexOf(install));
  expect(steps.indexOf(diagnostics)).toBeGreaterThan(steps.indexOf(report));
  expect(
    steps.find((step) => step.id === "npm-cache")?.["continue-on-error"],
  ).toBe(true);
  for (const step of [install, report])
    expect(step["continue-on-error"]).toBe(true);

  const id = z.string().min(1).parse(install.id);
  // A hyphenated step ID needs bracket access in the JavaScript evaluator.
  const evaluate = (
    condition: string | undefined,
    context: Record<string, unknown>,
  ) =>
    stepConditionValue(
      condition?.replaceAll(`steps.${id}`, `steps[${JSON.stringify(id)}]`),
      context,
    );
  for (const [cancelled, manifest, outcome, installs, reports] of [
    [false, true, "success", true, true],
    [false, true, "failure", true, false],
    [false, true, "skipped", true, false],
    [false, true, "cancelled", true, false],
    [false, false, "skipped", false, false],
    [false, false, "success", false, false],
    [true, true, "success", false, false],
  ] as const) {
    // A failed continue-on-error step still has a successful conclusion.
    const conclusion = outcome === "failure" ? "success" : outcome;
    const context = {
      steps: { [id]: { outcome, conclusion } },
      cancelled: () => cancelled,
      always: () => true,
      success: () => !cancelled,
      hashFiles: (path: string) =>
        manifest && path === ".cache/ci-job-timings/batch-manifest.json"
          ? "hash"
          : "",
    };
    const scenario = `cancelled=${cancelled}, manifest=${manifest}, install=${outcome}`;
    expect(evaluate(install.if, context), scenario).toBe(installs);
    expect(evaluate(report.if, context), scenario).toBe(reports);
    expect(evaluate(diagnostics.if, context), scenario).toBe(!cancelled);
  }
});

it("merges source and built reports exactly once using the workflow's shard matrix", async () => {
  const jobs = await workflow();
  const matrix = z
    .object({
      matrix: z.object({ shard: z.string().regex(/^\$\{\{.*\}\}$/u) }),
    })
    .parse(jobs["test-shard"]?.strategy).matrix.shard;
  const shards = z
    .array(z.string().regex(/^\d+\/\d+$/u))
    .min(1)
    .parse(
      runInNewContext(
        matrix.slice(3, -2),
        {
          fromJSON: JSON.parse,
          needs: {
            changes: {
              outputs: {
                test_shards: JSON.stringify(
                  testShards("fast", {
                    version: 3,
                    mode: "full",
                    reason: "Complete fast suite",
                  }),
                ),
              },
            },
          },
        },
        { timeout: 1_000 },
      ),
    );
  const labels = Object.fromEntries(
    ["source", "built"].map((group) => [
      group,
      z
        .string()
        .min(1)
        .parse(
          jobs[group === "source" ? "test-source" : "test-shard"]?.steps?.find(
            (step) => step.env?.VITEST_BLOB_LABEL,
          )?.env?.VITEST_BLOB_LABEL,
        ),
    ]),
  );
  const root = await createTestTempDirectory("rea-ci-group-merge-");
  const config = join(root, "vitest.config.mjs");
  await writeFile(
    config,
    `export default { test: { fsModuleCache: false, maxWorkers: 1, projects: [${["source", "built"].map((name) => `{ test: { name: "${name}", fsModuleCache: false, globals: true, include: ["${name}*.test.js"] } }`).join(",")}] } };`,
  );
  const files = [
    "source.test.js",
    ...Array.from(
      { length: shards.length },
      (_, index) => `built-${index}.test.js`,
    ),
  ];
  for (const file of files)
    await writeFile(
      join(root, file),
      'it("runs its selected group", () => expect(true).toBe(true));',
    );
  const vitest = fileURLToPath(
    new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  const progressReporter = fileURLToPath(
    new URL("../../../scripts/ci/test-progress-reporter.mjs", import.meta.url),
  );
  const blobs = new Map<string, Buffer>();
  const runs = [
    { group: "source", shard: [] },
    ...shards.map((shard) => ({ group: "built", shard: [`--shard=${shard}`] })),
  ];
  for (const { group, shard } of runs) {
    await executeWorkflowFixture(
      process.execPath,
      [
        vitest,
        "run",
        "--config",
        config,
        "--project",
        group,
        "--reporter=blob",
        ...(group === "built" ? [`--reporter=${progressReporter}`] : []),
        ...shard,
      ],
      {
        cwd: root,
        env: {
          ...workflowFixtureEnvironment(),
          VITEST_BLOB_LABEL: labels[group]!,
        },
        timeout: 20_000,
      },
    );
    for (const filename of await readdir(join(root, ".vitest/blob"))) {
      expect(blobs.has(filename)).toBe(false);
      blobs.set(filename, await readFile(join(root, ".vitest/blob", filename)));
    }
    // Separate hosted jobs start with independent report directories.
    await rm(join(root, ".vitest/blob"), { recursive: true });
  }
  expect(blobs.size).toBe(runs.length);
  await mkdir(join(root, ".vitest/blob"), { recursive: true });
  for (const [filename, bytes] of blobs)
    await writeFile(join(root, ".vitest/blob", filename), bytes);
  await executeWorkflowFixture(
    process.execPath,
    [
      vitest,
      "--config",
      config,
      "--merge-reports",
      "--reporter=json",
      "--outputFile.json=merged.json",
    ],
    { cwd: root, timeout: 20_000 },
  );
  const merged = z
    .object({
      success: z.literal(true),
      testResults: z.array(z.object({ name: z.string() })),
    })
    .parse(JSON.parse(await readFile(join(root, "merged.json"), "utf8")));
  expect(
    merged.testResults.map(({ name }) => name.split("/").at(-1)).sort(),
  ).toEqual(files.toSorted());
});

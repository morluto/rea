import { realpathSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig } from "vitest/config";
import { parseCLI } from "vitest/node";
import { prepareAndroidPlaywrightEnvironment } from "./scripts/lib/cli-process-environment.mjs";
import {
  BUILT_TEST_PROJECTS,
  SOURCE_TEST_PROJECTS,
} from "./scripts/lib/test-projects.mjs";

import {
  CiTestSequencer,
  WindowsCuratedSequencer,
} from "./tests/ciTestSequencer.js";
import {
  COVERAGE_DEADLINE_SCALE,
  HOSTED_RUNNER_DEADLINE_SCALE,
  LONG_RUNNING_DEADLINE_MS,
  remainingTestDeadline,
  TEST_DEADLINE_MS as BASE_TEST_DEADLINE_MS,
} from "./tests/support/testDeadlines.js";

prepareAndroidPlaywrightEnvironment(process.env, process.platform);

const CANONICAL_TEMPORARY_DIRECTORY = realpathSync(tmpdir());
const { options: testOptions } = parseCLI(
  ["vitest", ...process.argv.slice(2)],
  { allowUnknownOptions: true },
);
const COVERAGE_ENABLED = testOptions.coverage?.enabled === true;
const COVERAGE_SHARD = testOptions.shard !== undefined;
const DEDICATED_CI_RUNNER = process.env.GITHUB_ACTIONS === "true";
const MAX_TEST_WORKERS = Math.min(
  DEDICATED_CI_RUNNER ? 4 : 2,
  availableParallelism(),
);
const DEADLINE_SCALE =
  (COVERAGE_ENABLED ? COVERAGE_DEADLINE_SCALE : 1) *
  (DEDICATED_CI_RUNNER ? HOSTED_RUNNER_DEADLINE_SCALE : 1);
const TEST_DEADLINE_MS = {
  source: BASE_TEST_DEADLINE_MS.source * DEADLINE_SCALE,
  built: BASE_TEST_DEADLINE_MS.built * DEADLINE_SCALE,
} as const;

const pollPolicy = (deadlineMs: number) => {
  const timeout = remainingTestDeadline(deadlineMs, 0);
  return timeout === undefined ? {} : { timeout };
};

const TEST_PROJECTS = [...SOURCE_TEST_PROJECTS, ...BUILT_TEST_PROJECTS];
const PROJECT_POLICIES = {
  domain: {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
  services: {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
  adapters: { pool: "forks" as const, maxWorkers: MAX_TEST_WORKERS },
  composition: {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
  boundary: { pool: "forks" as const, maxWorkers: MAX_TEST_WORKERS },
  "cli-boundary": {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
    execArgv: ["--max-old-space-size=512"],
  },
  "process-boundary": {
    pool: "forks" as const,
    maxWorkers: 1,
    fileParallelism: false,
    sequence: { groupOrder: 1 },
  },
  "mcp-boundary": {
    pool: "threads" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
  acceptance: { pool: "forks" as const, maxWorkers: MAX_TEST_WORKERS },
  "process-global": { pool: "forks" as const, maxWorkers: MAX_TEST_WORKERS },
  conformance: {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
  evaluation: {
    pool: "forks" as const,
    maxWorkers: MAX_TEST_WORKERS,
  },
};

const ZERO_COVERAGE_THRESHOLDS = {
  statements: 0,
  branches: 0,
  functions: 0,
  lines: 0,
  "src/domain/**": {
    statements: 0,
    branches: 0,
    functions: 0,
    lines: 0,
  },
  "src/contracts/**": {
    statements: 0,
    branches: 0,
    functions: 0,
    lines: 0,
  },
};

const projects = TEST_PROJECTS.map((project) => {
  const policy =
    PROJECT_POLICIES[project.name as keyof typeof PROJECT_POLICIES];
  if (!policy)
    throw new Error(`Missing test runner policy for ${project.name}`);
  return {
    extends: true as const,
    test: {
      name: project.name,
      include: [...project.include],
      ...(project.exclude ? { exclude: [...project.exclude] } : {}),
      isolate: project.isolate !== false,
      testTimeout: TEST_DEADLINE_MS[project.group],
      hookTimeout: TEST_DEADLINE_MS[project.group],
      expect: { poll: pollPolicy(TEST_DEADLINE_MS[project.group]) },
      ...policy,
    },
  };
});

const sequencer =
  process.env.REA_CI_WINDOWS_CURATED === "1"
    ? WindowsCuratedSequencer
    : process.env.REA_CI_TEST_HISTORY_DIRECTORY
      ? CiTestSequencer
      : undefined;

export default defineConfig({
  test: {
    fsModuleCachePath: join(import.meta.dirname, ".cache", "vitest"),
    env: {
      TMPDIR: CANONICAL_TEMPORARY_DIRECTORY,
      REA_AGENT_RESULT_BUDGET_BYTES: String(10 * 1024 * 1024),
      REA_CLI_RETAINED_EVIDENCE_BYTES: "0",
    },
    maxWorkers: MAX_TEST_WORKERS,
    projects,
    ...(sequencer ? { sequence: { sequencer } } : {}),
    retry: 0,
    reporters: ["default"],
    runner: "./tests/processOwnershipRunner.ts",
    testTimeout: TEST_DEADLINE_MS.source,
    hookTimeout: TEST_DEADLINE_MS.source,
    expect: { poll: pollPolicy(TEST_DEADLINE_MS.source) },
    provide: { testDeadlineScale: DEADLINE_SCALE },
    server: {
      deps: {
        external: [
          /\/dist\/(?:cli|cli\/(?:argvParser|commandRegistry|coreBinaryCommands))\.js$/,
        ],
      },
    },
    tags: [
      {
        name: "long-running",
        description:
          "A bounded workload that needs more than its project's deadline",
        timeout: LONG_RUNNING_DEADLINE_MS * DEADLINE_SCALE,
      },
    ],
    coverage: {
      enabled: false,
      provider: "v8",
      reportsDirectory: join(
        tmpdir(),
        `rea-vitest-coverage-${String(process.pid)}`,
      ),
      include: ["src/**"],
      thresholds: COVERAGE_SHARD
        ? ZERO_COVERAGE_THRESHOLDS
        : {
            statements: 65,
            branches: 60,
            functions: 60,
            lines: 68,
            "src/domain/**": {
              statements: 80,
              branches: 75,
              functions: 75,
              lines: 80,
            },
            "src/contracts/**": {
              statements: 85,
              branches: 80,
              functions: 80,
              lines: 85,
            },
          },
      reporter: ["text", "text-summary"],
    },
  },
});

declare module "vitest" {
  export interface ProvidedContext {
    readonly testDeadlineScale: number;
    readonly canonicalSchemaFiles?: readonly (readonly [string, string])[];
    readonly cliDetailCommands?: readonly string[];
  }
}

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";
import {
  BUILT_TEST_PROJECTS,
  SOURCE_TEST_PROJECTS,
  projectForTest,
} from "../../../scripts/lib/test-projects.mjs";
import {
  developmentTestPlan,
  parseDevelopmentTestRequest,
} from "../../../scripts/lib/development-tests.mjs";

import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeRepositoryOxlintConfiguration } from "../../fixtures/oxlintConfiguration.js";

const repository = process.cwd();
const oxlint = join(repository, "node_modules/oxlint/bin/oxlint");

function readTrackedTests() {
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts"], {
    cwd: repository,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const groupCounts = new Map<string, number>();
  const firstByProject = new Map<string, string>();
  for (const file of files) {
    const { group, name } = projectForTest(file);
    groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
    if (!firstByProject.has(name)) firstByProject.set(name, file);
  }
  return { total: files.length, groupCounts, firstByProject };
}

let inventory: ReturnType<typeof readTrackedTests> | undefined;
function trackedTests() {
  return (inventory ??= readTrackedTests());
}

const runOxlint = async (
  processes: TestProcesses,
  cwd: string,
  config: string,
  files: readonly string[],
) => {
  const result = await processes.run(
    process.execPath,
    [oxlint, "--threads=1", "--config", config, "--format", "json", ...files],
    { cwd },
  );
  expect(result.signal, result.stderr).toBeNull();
  expect([0, 1], result.stderr).toContain(result.exitCode);
  return {
    exitCode: result.exitCode,
    report: JSON.parse(result.stdout) as {
      diagnostics?: Array<{
        code?: string;
        severity: string;
        filename: string;
        labels?: Array<{ span: { line: number } }>;
      }>;
    },
  };
};

describe("developer test-command coverage", () => {
  const { scripts } = JSON.parse(
    readFileSync(join(repository, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const selectedProjects = (command: string): string[] =>
    Array.from(command.matchAll(/--project\s+(\S+)/g), ([, name]) => name!);

  it.each(["test:boundary", "test:integration"])(
    "%s includes the isolated CLI setup owner",
    (command) => {
      const selected = selectedProjects(scripts[command]!);
      expect(selected).toContain(
        projectForTest("tests/boundary/cli/setupPythonDiscovery.test.ts").name,
      );
      expect(selected.includes("acceptance")).toBe(
        command === "test:integration",
      );
    },
  );

  it("keeps the isolated setup service in source watch coverage", () => {
    expect(selectedProjects(scripts["test:watch"]!)).toContain(
      projectForTest("src/application/SetupPythonEnvironment.test.ts").name,
    );
  });
});

describe("canonical test-project ownership", () => {
  it("assigns every tracked test file exactly once to source or built", () => {
    const { total, groupCounts } = trackedTests();
    const source = groupCounts.get("source") ?? 0;
    const built = groupCounts.get("built") ?? 0;
    expect(source).toBeGreaterThan(0);
    expect(built).toBeGreaterThan(0);
    expect(source + built).toBe(total);
    expect(
      SOURCE_TEST_PROJECTS.reduce(
        (count, project) => count + project.include.length,
        0,
      ),
    ).toBeGreaterThan(0);
    expect(
      BUILT_TEST_PROJECTS.every((project) => project.group === "built"),
    ).toBe(true);
    expect(() => projectForTest("tests/unowned/example.test.ts")).toThrow(
      "No test project owns",
    );
  });

  it("owns the Hopper real-provider conformance test as built and requires preparation", () => {
    const testPath =
      "tests/conformance/providers/hopper/realHopperSearch.test.ts";
    expect(projectForTest(testPath)).toMatchObject({
      name: "boundary",
      group: "built",
    });
    expect(() => parseDevelopmentTestRequest("local", [testPath])).toThrow(
      `Use test:focused for built test projects: ${testPath}`,
    );
    const request = parseDevelopmentTestRequest("focused", [testPath]);
    expect(developmentTestPlan(request)).toMatchObject({ needsBuild: true });
  });
});

describe("Vitest project configuration", () => {
  processTest.for(
    [
      { flags: [], timeout: 30_000, lines: 68, alsoHosted: true },
      { flags: ["--coverage"], timeout: 60_000, lines: 68 },
      { flags: ["--coverage.enabled"], timeout: 60_000, lines: 68 },
      { flags: ["--coverage=false"], timeout: 30_000, lines: 68 },
      {
        flags: ["--coverage.enabled=false"],
        timeout: 30_000,
        lines: 68,
      },
      {
        flags: ["--coverage.provider=v8"],
        timeout: 30_000,
        lines: 68,
      },
      {
        flags: ["--coverage.enabled", "--shard", "1/6"],
        timeout: 60_000,
        lines: 0,
        alsoHosted: true,
      },
      {
        flags: ["--coverage.enabled=false", "--shard=1/6"],
        timeout: 30_000,
        lines: 0,
      },
    ].flatMap(({ alsoHosted, ...policy }) => [
      { ...policy, hosted: false, workers: 2, scale: 1 },
      // Check hosted scaling with coverage both off and on.
      ...(alsoHosted
        ? [{ ...policy, hosted: true, workers: 4, scale: 2 }]
        : []),
    ]),
  )(
    "resolves worker resources from actual CLI options: $flags (hosted: $hosted)",
    async (
      { flags, timeout, lines, hosted, workers, scale },
      { processes },
    ) => {
      const root = await createTestTempDirectory("rea-vitest-worker-policy-");
      const script = join(root, "worker-policy.mjs");
      await writeFile(
        script,
        `
      import config from ${JSON.stringify(pathToFileURL(join(repository, "vitest.config.ts")).href)};
      const project = (name) => config.test.projects.find(project => project.test.name === name).test;
      const deadlines = (name) => [project(name).testTimeout, project(name).hookTimeout];
      console.log(JSON.stringify({
        execArgv: project('cli-boundary').execArgv,
        deadlines: {
          default: [config.test.testTimeout, config.test.hookTimeout],
          source: deadlines('domain'),
          built: deadlines('cli-boundary'),
          longRunning: config.test.tags.find(tag => tag.name === 'long-running').timeout,
        },
        lines: config.test.coverage.thresholds.lines,
        workers: config.test.maxWorkers,
      }));
    `,
      );
      const result = await processes.run(
        process.execPath,
        ["--import", "tsx", script, ...flags],
        {
          cwd: repository,
          // Select the runner explicitly; CI itself sets GITHUB_ACTIONS.
          env: { ...process.env, GITHUB_ACTIONS: hosted ? "true" : "" },
        },
      );
      // Deadlines are hang detection owned by the project: the source
      // deadline scales with coverage and hosted runners, built projects allow
      // four times it, and the long-running tag ten times.
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        execArgv: ["--max-old-space-size=512"],
        deadlines: {
          default: [timeout * scale, timeout * scale],
          source: [timeout * scale, timeout * scale],
          built: [4 * timeout * scale, 4 * timeout * scale],
          longRunning: 10 * timeout * scale,
        },
        lines,
        workers: Math.min(workers, availableParallelism()),
      });
    },
  );
});

describe("test module isolation", () => {
  it.each([
    [
      "tests/process-global/evidenceBundleHeadroom.test.ts",
      "process-global",
      "built",
    ],
    [
      "tests/process-global/javascriptAnalysisCancellation.test.ts",
      "process-global",
      "built",
    ],
  ])("keeps %s in its isolated preparation group", (path, name, group) => {
    expect(projectForTest(path)).toMatchObject({ name, group });
  });

  processTest(
    "uses canonical project selectors and module isolation in Vitest",
    async ({ processes }) => {
      const root = await createTestTempDirectory("rea-vitest-project-policy-");
      const script = join(root, "project-policy.mjs");
      await writeFile(
        script,
        `
      import config from ${JSON.stringify(pathToFileURL(join(repository, "vitest.config.ts")).href)};
      console.log(JSON.stringify(config.test.projects.map(({ test }) => ({
        name: test.name,
        include: test.include,
        exclude: test.exclude ?? [],
        isolate: test.isolate,
      }))));
    `,
      );
      const result = await processes.run(
        process.execPath,
        ["--import", "tsx", script],
        { cwd: repository },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const canonical = [...SOURCE_TEST_PROJECTS, ...BUILT_TEST_PROJECTS].map(
        ({ name, include, exclude, isolate }) => ({
          name,
          include,
          exclude: exclude ?? [],
          isolate: isolate !== false,
        }),
      );
      const configured = JSON.parse(result.stdout) as typeof canonical;
      expect(configured.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
        canonical.sort((a, b) => a.name.localeCompare(b.name)),
      );
    },
  );

  processTest(
    "enforces configured module-mock isolation across every canonical project",
    async ({ processes }) => {
      const root = await createTestTempDirectory("rea-vitest-mock-probe-");
      const config = await writeRepositoryOxlintConfiguration(root);
      const { firstByProject } = trackedTests();
      const probes = [...SOURCE_TEST_PROJECTS, ...BUILT_TEST_PROJECTS].map(
        (project) => {
          const path = firstByProject.get(project.name);
          if (path === undefined)
            throw new Error(`No tracked test in ${project.name}`);
          return { path, isolated: project.isolate !== false };
        },
      );
      for (const probe of probes) {
        const path = join(root, probe.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          [
            'import { vi, vi as testing } from "vitest";',
            'import * as namespace from "vitest";',
            'vi.mock("./dependency.js");',
            'testing.doMock("./other.js");',
            'namespace.vi.mock("./third.js");',
            'namespace.vi.doMock("./fourth.js");',
            'const local = { mock() {}, doMock() {} }; local.mock("unrelated"); local.doMock("unrelated");',
          ].join("\n"),
        );
      }
      const { exitCode, report } = await runOxlint(
        processes,
        root,
        config,
        probes.map(({ path }) => path),
      );
      expect(exitCode).toBe(1);
      const errors =
        report.diagnostics?.filter(
          ({ code, severity }) =>
            code === "rea(no-shared-module-mock)" && severity === "error",
        ) ?? [];
      expect(errors).toHaveLength(
        4 * probes.filter(({ isolated }) => !isolated).length,
      );
      for (const probe of probes) {
        const lines = errors
          .filter(
            ({ filename }) =>
              resolve(root, filename) === resolve(root, probe.path),
          )
          .flatMap(({ labels }) => labels?.map(({ span }) => span.line) ?? [])
          .sort((a, b) => a - b);
        expect(lines, probe.path).toEqual(probe.isolated ? [] : [3, 4, 5, 6]);
      }
    },
  );
});

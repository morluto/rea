import { execFileSync } from "node:child_process";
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

  it("preserves include and exclude matches across repeated separators", () => {
    expect(projectForTest("tests/boundary//cli/example.test.ts")).toBe(
      projectForTest("tests/boundary/cli/example.test.ts"),
    );
  });

  it("matches root and nested tests without admitting hidden paths", () => {
    expect(projectForTest("src//domain/sub/example.test.ts")).toBe(
      projectForTest("src/domain/sub/example.test.ts"),
    );
    expect(projectForTest("src/root.test.ts").name).toBe("adapters");
    expect(projectForTest("src/cli/example.test.ts").name).toBe("adapters");
    for (const path of [
      "src/clients/example.test.ts",
      "src/.hidden.test.ts",
      "src/domain/.hidden/example.test.ts",
      "src/domain/some/.hidden.test.ts",
      "tests/acceptance/.hidden/example.test.ts",
    ])
      expect(() => projectForTest(path)).toThrow(
        `No test project owns ${path}`,
      );
  });

  it("rejects dot segments before checking project ownership", () => {
    for (const path of [
      "./src/domain/sample.test.ts",
      "src/./domain/sample.test.ts",
      "src/domain/../cli/sample.test.ts",
    ])
      expect(() => projectForTest(path)).toThrow(
        `Expected a normalized repository test path: ${path}`,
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

async function readWorkerPolicies(
  processes: TestProcesses,
  hosted: boolean,
  flags: readonly string[][],
): Promise<readonly unknown[]> {
  const root = await createTestTempDirectory("rea-vitest-worker-policy-");
  const script = join(root, "worker-policy.mjs");
  await writeFile(
    script,
    `
    const url = new URL(${JSON.stringify(pathToFileURL(join(repository, "vitest.config.ts")).href)});
    const policies = [];
    for (const [index, flags] of ${JSON.stringify(flags)}.entries()) {
      process.argv.splice(2, process.argv.length - 2, ...flags);
      url.searchParams.set("policy", String(index));
      const { default: config } = await import(url.href);
      const project = (name) => config.test.projects.find(project => project.test.name === name).test;
      const deadlines = (name) => [project(name).testTimeout, project(name).hookTimeout];
      policies.push({
        fsModuleCachePath: config.test.fsModuleCachePath,
        execArgv: project('cli-boundary').execArgv,
        deadlines: {
          default: [config.test.testTimeout, config.test.hookTimeout],
          source: deadlines('domain'),
          built: deadlines('cli-boundary'),
          longRunning: config.test.tags.find(tag => tag.name === 'long-running').timeout,
        },
        lines: config.test.coverage.thresholds.lines,
        workers: config.test.maxWorkers,
      });
    }
    console.log(JSON.stringify(policies));
  `,
  );
  const result = await processes.run(
    process.execPath,
    ["--import", "tsx", script],
    {
      cwd: repository,
      env: { ...process.env, GITHUB_ACTIONS: hosted ? "true" : "" },
    },
  );
  expect(result.exitCode, result.stderr).toBe(0);
  const policies: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(policies) || policies.length !== flags.length)
    throw new Error("Missing Vitest worker policy results");
  return policies;
}

describe("Vitest project configuration", () => {
  const cases = [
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
  ];
  for (const { hosted, workers, scale } of [
    { hosted: false, workers: 2, scale: 1 },
    { hosted: true, workers: 4, scale: 2 },
  ]) {
    const policies = cases.filter(({ alsoHosted }) => !hosted || alsoHosted);
    let results: Promise<readonly unknown[]> | undefined;
    processTest.for(
      policies.map((policy, index) => ({ ...policy, hosted, index })),
    )(
      "resolves worker resources from actual CLI options: $flags (hosted: $hosted)",
      async ({ index, timeout, lines }, { processes }) => {
        results ??= readWorkerPolicies(
          processes,
          hosted,
          policies.map(({ flags }) => flags),
        );
        expect((await results)[index]).toEqual({
          fsModuleCachePath: join(repository, ".cache", "vitest"),
          execArgv: ["--max-old-space-size=1024"],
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
  }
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

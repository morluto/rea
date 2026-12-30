import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { z } from "zod";

import {
  isDarwinGatedTestSource,
  isWindowsX64GatedTestSource,
} from "../../../scripts/ci/darwin-gated-tests.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowFixtureEnvironment,
  workflowGit,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  readWorkflow,
  stepConditionValue,
  stepsSchema,
} from "../../support/workflowSteps.js";

const script = fileURLToPath(
  new URL("../../../scripts/ci/darwin-gated-tests.mjs", import.meta.url),
);

const DIRECTORY = "tests/boundary/filesystem";

const FIXTURES = {
  "darwinTemplate.test.ts":
    'it.runIf(process.platform === `darwin`)("runs", () => {});',
  "dynamicTemplate.test.ts":
    'const target = process.env.TARGET ?? "darwin"; it.runIf(process.platform === `darwin${target}`)("dynamic", () => {});',
  "darwinSkip.test.ts": `it.skipIf(process.platform !== "darwin")("runs", () => {});`,
  "darwinRun.test.ts": `describe.runIf(process.platform === "darwin")("runs", () => {});`,
  "darwinConditional.test.ts": `const supported = process.platform === "darwin" ? process.arch === "arm64" : false; it.runIf(supported)("arm", () => {});`,
  "portableConditional.test.ts": `it.skipIf(process.platform === "darwin" ? false : process.env.SKIP === "1")("optional", () => {});`,
  "darwinConstant.test.ts": `const onDarwin = process.platform === "darwin";\nit.skipIf(!onDarwin)("runs", () => {});`,
  "darwinArm64.test.ts": `it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("runs", () => {});`,
  "darwinCaseConstant.test.ts": `const onDarwin = process.platform === "darwin";\nit.each(["portable", ...(onDarwin ? ["plist"] : [])])("%s", () => {});`,
  "darwinNamed.test.ts": `const cases = ["portable", ...(process.platform === "darwin" ? ["plist"] : [])] as const; it.each(cases)("%s", () => {});`,
  "darwinEmptyAlias.test.ts": `const noCases = [] as string[]; const alias = noCases; it.each(["portable", ...(process.platform === "darwin" ? ["plist"] : alias)])("%s", () => {});`,
  "darwinPopulatedAlias.test.ts": `const rows = []; const alias = rows; if (process.platform === "darwin") alias.push("plist"); it.for(process.platform === "darwin" ? rows : [])("%s", () => {});`,
  "darwinWrappedEmpty.test.ts": `it.for(process.platform === "darwin" ? ([] as string[]) : [])("%s", () => {});`,
  "darwinSpread.test.ts": `const extra = process.platform === "darwin" ? ["plist"] : []; const alias = extra; it.for(["portable", ...alias])("%s", () => {});`,
  "darwinSpreadEmptyAlias.test.ts": `const extra = []; const noCases = [...extra]; it.for(process.platform === "linux" ? noCases : ["plist"])("%s", () => {});`,
  "portableEmptySpread.test.ts": `it.each(process.platform === "linux" ? [] : [...[]])("%s", () => {});`,
  "darwinNestedSpread.test.ts": `const extra = process.platform === "darwin" ? ["plist"] : []; const cases = process.platform === "win32" ? [] : ["portable", ...extra]; it.each(cases)("%s", () => {});`,
  "darwinImported.test.ts": `import { platform as host } from "node:process"; it.runIf(host === "darwin")("mac", () => {});`,
  "darwinQuotedImport.test.ts": `import { "platform" as host } from "node:process"; it.runIf(host === "darwin")("mac", () => {});`,
  "foreignPlatform.test.ts": `import { platform } from "./other"; it.runIf(platform === "darwin")("other", () => {});`,
  "shadowedPlatform.test.ts": `import { platform } from "node:process"; function register(platform: string) { it.runIf(platform === "darwin")("other", () => {}); }`,
  "darwinLocalCases.test.ts": `const cases = ["portable"]; describe("local table", () => { const cases = process.platform === "darwin" ? ["plist"] : []; it.each(cases)("%s", () => {}); });`,
  "shadowedCases.test.ts": `const cases = process.platform === "darwin" ? ["plist"] : []; describe.runIf(process.platform === "win32")("local table", () => { const cases = ["portable"]; it.each(cases)("%s", () => {}); });`,
  "shadowedGate.test.ts": `const onDarwin = process.platform === "darwin"; describe("local condition", () => { const onDarwin = false; it.skipIf(!onDarwin)("skipped everywhere", () => {}); });`,
  "shadowedProcess.test.ts": `const process = { platform: "linux" }; it.skipIf(process.platform === "linux")("skipped everywhere", () => {});`,
  "unusedCases.test.ts": `const unused = process.platform === "darwin" ? ["plist"] : []; const cases = ["portable"]; it.each(cases)("%s", () => unused);`,
  "cyclicCases.test.ts": `const a = b; const b = a; const mac = process.platform === "darwin" ? ["plist"] : []; it.each(a)("%s", () => {});`,
  "darwinReversed.test.ts": `it.for(["portable", ...("linux" === process.platform ? [] : ["plist"])])("%s", () => {});`,
  "darwinCases.test.ts": `it.for(["portable", ...(process.platform === "darwin" ? ["plist"] : [])])("%s", () => {});`,
  "notLinux.test.ts": `it.skipIf(process.platform === "linux")("runs", () => {});`,
  "ungated.test.ts": `it("runs everywhere", () => {});`,
  "linuxOnly.test.ts": `it.skipIf(process.platform !== "linux")("runs", () => {});`,
  "posixHosts.test.ts": `it.skipIf(!["darwin", "linux"].includes(process.platform))("runs", () => {});`,
  "darwinArrayAlias.test.ts": `const unsupported = ["linux", "win32"] as const; const alias = (unsupported satisfies readonly string[]); it.skipIf(alias.includes(process.platform))("runs", () => {});`,
  "darwinSharedArray.test.ts": `const unsupported = ["linux", "win32"] as const; it.skipIf(unsupported.includes(process.platform))("runs", () => {}); it.runIf(!unsupported.includes(process.platform))("also runs", () => {});`,
  "mutatedArrayAlias.test.ts": `const hosts = ["linux"]; const writer = hosts; const reader = hosts; writer.pop(); it.skipIf(reader.includes(process.platform))("portable", () => {});`,
  "escapedArrayAlias.test.ts": `const hosts = ["linux"]; function clear(values: string[]) { values.pop(); } clear(hosts); it.skipIf(hosts.includes(process.platform))("portable", () => {});`,
  "portableArrayAlias.test.ts": `const hosts = ["darwin", "linux"] as const; it.runIf(hosts.includes(process.platform))("runs", () => {});`,
  "windowsOnly.test.ts": `it.runIf(process.platform === "win32")("runs", () => {});`,
  "notDarwin.test.ts": `it.skipIf(process.platform === "darwin")("runs", () => {});`,
  "unknownGate.test.ts": `it.skipIf(process.env.CI === "1")("runs", () => {});`,
  "portableCases.test.ts": `it.for([...(process.platform === "darwin" ? ["mac"] : ["linux"])])("%s", () => {});`,
} as const;

const GATED = [
  "darwinArm64.test.ts",
  "darwinArrayAlias.test.ts",
  "darwinCaseConstant.test.ts",
  "darwinCases.test.ts",
  "darwinConditional.test.ts",
  "darwinConstant.test.ts",
  "darwinEmptyAlias.test.ts",
  "darwinImported.test.ts",
  "darwinLocalCases.test.ts",
  "darwinNamed.test.ts",
  "darwinNestedSpread.test.ts",
  "darwinPopulatedAlias.test.ts",
  "darwinQuotedImport.test.ts",
  "darwinReversed.test.ts",
  "darwinRun.test.ts",
  "darwinSharedArray.test.ts",
  "darwinSkip.test.ts",
  "darwinSpread.test.ts",
  "darwinSpreadEmptyAlias.test.ts",
  "darwinTemplate.test.ts",
  "notLinux.test.ts",
].map((name) => `${DIRECTORY}/${name}`);

const fixtureRepository = async (files: Readonly<Record<string, string>>) => {
  const directory = await createTestTempDirectory("rea-ci-darwin-gated-");
  await workflowGit(directory, ["init", "--initial-branch=main"]);
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), `${source}\n`);
  }
  await workflowGit(directory, ["add", "."]);
  await workflowGit(directory, ["commit", "-m", "fixture tests"]);
  return directory;
};

const discover = (directory: string) =>
  executeWorkflowFixture(process.execPath, [script], {
    cwd: directory,
    env: workflowFixtureEnvironment(),
  });

it("ignores platform gates that read a shadowed process object", () => {
  const darwin = `const process = { platform: "linux" };\nit.skipIf(process.platform === "linux")("never runs", () => {});`;
  const windows = `const process = { platform: "win32" };\nit.runIf(process.platform === "win32")("never runs", () => {});`;
  expect(isDarwinGatedTestSource(darwin)).toBe(false);
  expect(isWindowsX64GatedTestSource(windows)).toBe(false);
});

it("discovers platform gates that import the Node process default by name", () => {
  const imported = `import { default as process } from "node:process";`;
  expect(
    isDarwinGatedTestSource(
      `${imported}\nit.runIf(process.platform === "darwin")("selected", () => {});`,
    ),
  ).toBe(true);
  expect(
    isWindowsX64GatedTestSource(
      `${imported}\nit.runIf(process.platform === "win32")("selected", () => {});`,
    ),
  ).toBe(true);
});

it("resolves process object imports by binding for both platform lanes", () => {
  for (const declaration of [
    'import host from "node:process";',
    'import * as host from "process";',
    'import { default as host } from "node:process";',
  ]) {
    expect(
      isDarwinGatedTestSource(
        `${declaration} it.each(host.platform === "darwin" ? ["plist"] : [])("%s", () => {});`,
      ),
      declaration,
    ).toBe(true);
    expect(
      isWindowsX64GatedTestSource(
        `${declaration} it.runIf(host.platform === "win32" && host.arch === "x64")("windows", () => {});`,
      ),
      declaration,
    ).toBe(true);
  }
});

it("does not treat an arbitrary platform receiver as Node process", () => {
  for (const declaration of [
    "",
    'import host from "./process";',
    'import type host from "node:process";',
    'import { env as host } from "node:process";',
    'import host from "node:process"; const register = (host) =>',
  ]) {
    expect(
      isDarwinGatedTestSource(
        `${declaration} it.runIf(host.platform === "darwin")("mac", () => {});`,
      ),
      declaration,
    ).toBe(false);
  }
});

it("evaluates shared gate constants independently for Linux and macOS", async () => {
  const path = `${DIRECTORY}/sharedGate.test.ts`;
  const source = [
    'const gate0 = process.platform === "darwin";',
    ...Array.from({ length: 22 }, (_, index) => {
      const prior = "gate" + String(index);
      return `const gate${String(index + 1)} = ${prior} && ${prior};`;
    }),
    'it.runIf(gate22)("mac", () => {});',
  ].join("\n");
  const directory = await fixtureRepository({ [path]: source });
  expect((await discover(directory)).stdout.trim()).toBe(path);
});

it("discovers gates that reference short-circuited constants", async () => {
  const and = `${DIRECTORY}/shortCircuitAnd.test.ts`;
  const or = `${DIRECTORY}/shortCircuitOr.test.ts`;
  const directory = await fixtureRepository({
    [and]:
      'const a = false && b; const b = a; it.runIf(process.platform === "darwin" || a || b)("mac", () => {});',
    [or]: 'const a = true || b; const b = a; it.runIf(process.platform === "darwin" || !a || !b)("mac", () => {});',
  });
  expect((await discover(directory)).stdout.trim().split("\n").sort()).toEqual([
    and,
    or,
  ]);
});

it("handles shared empty case spreads without losing populated siblings or following cycles", async () => {
  const table = [
    "const rows0 = [];",
    ...Array.from({ length: 22 }, (_, i) => {
      const prev = "rows" + String(i);
      return `const rows${String(i + 1)} = [...${prev}, ...${prev}];`;
    }),
  ].join("\n");
  const cases = (other: string) =>
    `${table}\nit.each(process.platform === "darwin" ? ["plist"] : ${other})("%s", () => {});`;
  const path = `${DIRECTORY}/empty.test.ts`;
  const directory = await fixtureRepository({
    [path]: cases("rows22"),
    [`${DIRECTORY}/populated.test.ts`]: cases('[...rows22, "portable"]'),
    [`${DIRECTORY}/cycle.test.ts`]: "const loop = [...loop];\n" + cases("loop"),
  });
  expect((await discover(directory)).stdout.trim()).toBe(path);
});

it("lists exactly the tracked tests that run on macOS but never on Linux", async () => {
  const directory = await fixtureRepository(
    Object.fromEntries(
      Object.entries(FIXTURES).map(([name, source]) => [
        `${DIRECTORY}/${name}`,
        source,
      ]),
    ),
  );
  await writeFile(
    join(directory, DIRECTORY, "untracked.test.ts"),
    FIXTURES["darwinSkip.test.ts"],
  );
  const { stdout } = await discover(directory);
  expect(stdout.trim().split("\n")).toEqual(GATED);
});

const selectedTests = (files: readonly string[]) =>
  JSON.stringify({
    version: 3,
    mode: "selected",
    reason: "changed tests",
    files,
    shards: 1,
  });

it("confirms every selected candidate before clearing the macOS lane", async () => {
  const portable = `${DIRECTORY}/portable.test.ts`;
  const gated = `${DIRECTORY}/notLinux.test.ts`;
  const named = `${DIRECTORY}/darwinNamed.test.ts`;
  const nested = `${DIRECTORY}/darwinNestedSpread.test.ts`;
  const shadowed = `${DIRECTORY}/shadowedCases.test.ts`;
  const cases = `${DIRECTORY}/darwinCaseConstant.test.ts`;
  const aliased = `${DIRECTORY}/aliased.test.ts`;
  const directory = await fixtureRepository({
    [portable]:
      'const target = { platform: "linux" }; it.skipIf(process.platform === "win32")("portable", () => target);',
    [gated]: FIXTURES["notLinux.test.ts"],
    [named]: FIXTURES["darwinNamed.test.ts"],
    [nested]: FIXTURES["darwinNestedSpread.test.ts"],
    [shadowed]: FIXTURES["shadowedCases.test.ts"],
    [cases]: FIXTURES["darwinCaseConstant.test.ts"],
    [aliased]:
      'import runtime from "node:process"; it.runIf(runtime.platform === "darwin")("mac", () => {});',
  });
  const confirm = (files: readonly string[]) =>
    executeWorkflowFixture(process.execPath, [script, "--confirm-selected"], {
      cwd: directory,
      env: workflowFixtureEnvironment({
        CI_TEST_SELECTION: selectedTests(files),
      }),
    });
  await expect(confirm([portable])).resolves.toMatchObject({
    stdout: "apple=false\n",
  });
  await expect(confirm([portable, aliased])).resolves.toMatchObject({
    stdout: "apple=true\n",
  });
  await expect(confirm([portable, gated])).resolves.toMatchObject({
    stdout: "apple=true\n",
  });
  await expect(confirm([portable, cases])).resolves.toMatchObject({
    stdout: "apple=true\n",
  });
  await expect(confirm([portable, named])).resolves.toMatchObject({
    stdout: "apple=true\n",
  });
  await expect(confirm([nested])).resolves.toMatchObject({
    stdout: "apple=true\n",
  });
  await expect(confirm([shadowed])).resolves.toMatchObject({
    stdout: "apple=false\n",
  });
  await expect(confirm([])).rejects.toMatchObject({ code: 1 });
});

it("fails closed when no test is gated to macOS", async () => {
  const directory = await fixtureRepository({
    [`${DIRECTORY}/ungated.test.ts`]: FIXTURES["ungated.test.ts"],
    [`${DIRECTORY}/linuxOnly.test.ts`]: FIXTURES["linuxOnly.test.ts"],
  });
  await expect(discover(directory)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No darwin-gated test files"),
  });
});

it("fails closed on a gated test that no Vitest project owns", async () => {
  const directory = await fixtureRepository({
    "fixtures/darwinSkip.test.ts": FIXTURES["darwinSkip.test.ts"],
  });
  await expect(discover(directory)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No test project owns"),
  });
});

it("runs every discovered macOS-gated test in the macOS lane", async () => {
  const workflow = z
    .object({
      jobs: z.object({
        changes: z.object({ outputs: z.record(z.string(), z.string()) }),
        build: z.object({
          outputs: z.record(z.string(), z.string()),
          steps: stepsSchema.element
            .extend({ id: z.string().optional() })
            .array(),
        }),
        "apple-artifacts": z.object({
          "runs-on": z.string(),
          env: z.object({ APPLE_COMPILER_SUITE: z.string() }),
          steps: stepsSchema,
        }),
      }),
    })
    .parse(await readWorkflow());
  const { build, changes } = workflow.jobs;
  expect(changes.outputs.select_apple_packaged_tests).toBe(
    "${{ steps.plan.outputs.select_apple_packaged_tests }}",
  );
  expect(build.steps.find(({ id }) => id === "apple-inventory")).toMatchObject({
    if: "needs.changes.outputs.apple == 'true' && steps.apple-tests.outputs.apple != 'false' && contains(fromJSON(needs.changes.outputs.apple_suites), 'tests')",
    env: {
      CI_TEST_SELECTION:
        "${{ needs.changes.outputs.select_apple_packaged_tests == 'true' && needs.changes.outputs.test_selection || '' }}",
    },
    run: 'node scripts/ci/apple-native-test-inventory.mjs --github-output >> "$GITHUB_OUTPUT"',
  });
  expect(build.outputs).toMatchObject({
    apple_compiler_tests: "${{ steps.apple-inventory.outputs.compiler }}",
    apple_packaged_tests: "${{ steps.apple-inventory.outputs.packaged }}",
    apple_compiler_checkout:
      "${{ steps.apple-inventory.outputs.compiler_checkout }}",
    apple_packaged_checkout:
      "${{ steps.apple-inventory.outputs.packaged_checkout }}",
  });
  const job = workflow.jobs["apple-artifacts"];
  expect(job["runs-on"]).toMatch(/^macos-/u);
  const runs = (suite: string, suites: string[]) => {
    const APPLE_COMPILER_SUITE = conditionValue(job.env.APPLE_COMPILER_SUITE, {
      needs: { changes: { outputs: { apple_suites: JSON.stringify(suites) } } },
      fromJSON: JSON.parse,
      contains: (rows: string[], name: string) => rows.includes(name),
    });
    return job.steps.filter(
      (step) =>
        step.if &&
        stepConditionValue(step.if, {
          matrix: { suite },
          env: { APPLE_COMPILER_SUITE },
        }),
    );
  };
  const run =
    'read -r -a tests <<< "${TEST_FILES:?}"\nnode --run test:focused -- "${tests[@]}"\n';
  const phase = (files: string) => ({
    run,
    env: {
      TEST_FILES: files,
      NODE_COMPILE_CACHE: "${{ runner.temp }}/vitest-bytecode",
    },
  });
  const compiler = phase("${{ needs.build.outputs.apple_compiler_tests }}");
  const buildHelper = { run: "node scripts/ci/prepare-apple-test-helper.mjs" };
  const packaged = [
    buildHelper,
    phase("${{ needs.build.outputs.apple_packaged_tests }}"),
  ];
  const both = ["tests", "formats"];
  expect(runs("formats", both)).toMatchObject([
    compiler,
    buildHelper,
    { name: "Verify Apple artifact formats and metadata" },
  ]);
  expect(runs("tests", both)).toMatchObject([
    { run: "node --run build:cached" },
    ...packaged,
  ]);
  expect(runs("tests", ["tests"])).toMatchObject([compiler, ...packaged]);
  expect(runs("selected", ["selected"])).toMatchObject([
    { run: "node scripts/ci/test-group.mjs focused-selected" },
  ]);
});

const inventoryUrl = new URL(
  "../../../scripts/ci/apple-native-test-inventory.mjs",
  import.meta.url,
);
const inventory = fileURLToPath(inventoryUrl);

it("emits no partial Apple inventory when the packaged phase is empty", async () => {
  const directory = await fixtureRepository({
    "tests/boundary/process/example.test.ts": FIXTURES["darwinSkip.test.ts"],
  });
  await expect(
    executeWorkflowFixture(process.execPath, [inventory, "--github-output"], {
      cwd: directory,
      env: workflowFixtureEnvironment(),
    }),
  ).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining(
      "No tests were selected for the packaged Apple phase",
    ),
  });
});

it("runs every Apple test once and keeps compiler-sensitive cases on the fallback path", async () => {
  const { requiredAppleTests } = z
    .object({ requiredAppleTests: z.array(z.string()) })
    .parse(await import(inventoryUrl.href));
  const explicit = "tests/boundary/filesystem/installScript.test.ts";
  const processCase =
    "tests/boundary/process/darwinProcessRunTokenReader.test.ts";
  const setupCase =
    "tests/acceptance/setup/registrationRuntimeEnvironmentCli.test.ts";
  const availability =
    "tests/boundary/mcp/hostRestrictedAvailabilityMcp.test.ts";
  const unavailableCompiler = "tests/acceptance/darwinAvailabilityMcp.test.ts";
  const notices = "tests/boundary/process/packageNoticeLinks.test.ts";
  const packaged = [
    "tests/boundary/cli/rawDiskImageCli.test.ts",
    "tests/conformance/cursorPlugin.test.ts",
  ];
  const directory = await fixtureRepository(
    Object.fromEntries(
      [
        ...requiredAppleTests,
        processCase,
        setupCase,
        availability,
        unavailableCompiler,
        notices,
        ...packaged,
      ].map((name) => [name, FIXTURES["darwinSkip.test.ts"]]),
    ),
  );
  const tests = async (
    phase: "compiler" | "packaged" | "--github-output",
    selection = "",
  ) => {
    const { stdout } = await executeWorkflowFixture(
      process.execPath,
      [inventory, phase],
      {
        cwd: directory,
        env: workflowFixtureEnvironment({ CI_TEST_SELECTION: selection }),
      },
    );
    return stdout.trim();
  };
  const compiler = (await tests("compiler")).split(" ");
  expect(compiler).toEqual(expect.arrayContaining(requiredAppleTests));
  expect(compiler).toEqual(
    expect.arrayContaining([
      processCase,
      setupCase,
      availability,
      unavailableCompiler,
      notices,
    ]),
  );
  expect(compiler.filter((file) => file === explicit)).toHaveLength(1);
  expect((await tests("packaged")).split(" ")).toEqual(packaged);
  const checkout = (files: string[]) =>
    JSON.stringify(
      [
        "!/CHANGELOG.md",
        "!/docs/readme/",
        "!/docs/verification/analysis-efficiency/",
        "!/docs/development/",
        "!/docs/providers/",
        "!/docs/reference/",
        "!/tests/fixtures/cli-parity/",
        "!/tests/support/analysis-efficiency/",
        ...files.map((path) => "/" + path),
      ].join("\n"),
    );
  const expected = (files: string[]) =>
    [
      "compiler=" + compiler.join(" "),
      "packaged=" + files.join(" "),
      "compiler_checkout=" + checkout(compiler),
      "packaged_checkout=" + checkout(files),
    ].join("\n");
  expect(await tests("--github-output")).toBe(expected(packaged));
  const affected = packaged.slice(1);
  expect(
    await tests("--github-output", selectedTests([explicit, ...affected])),
  ).toBe(expected(affected));
  expect(await tests("--github-output", selectedTests([processCase]))).toBe(
    expected(packaged),
  );
  await expect(tests("--github-output", "{}")).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("Invalid portable test selection plan"),
  });
  await workflowGit(directory, ["rm", explicit]);
  await workflowGit(directory, ["commit", "-m", "omit a required input"]);
  expect((await tests("--github-output")).split("\n").slice(-2)).toEqual([
    "compiler_checkout=",
    "packaged_checkout=",
  ]);
});

it("recognizes Windows gates written as exclusions of the other platforms", () => {
  for (const condition of [
    'process.platform !== "linux" && process.platform !== "darwin"',
    'process.platform !== "darwin" && process.platform !== "linux"',
    'process.platform === "linux" || process.platform === "darwin" ? false : true',
  ])
    expect(
      isWindowsX64GatedTestSource(
        `it.runIf(${condition})("windows only", () => {});`,
      ),
    ).toBe(true);
  expect(
    isWindowsX64GatedTestSource(
      'const example = "win32";\nit.runIf(true)("portable", () => {});',
    ),
  ).toBe(false);
});

it("recognizes platform gates that call named Node OS imports", () => {
  expect(
    isWindowsX64GatedTestSource(
      'import { platform as host, arch } from "node:os"; it.runIf(host() === "win32" && arch() === "x64")("win",()=>{});',
    ),
  ).toBe(true);
  expect(
    isDarwinGatedTestSource(
      'import { platform } from "os"; it.each(platform() === "darwin" ? ["plist"] : [])("%s",()=>{});',
    ),
  ).toBe(true);
});

it.each([
  'import { platform } from "./os";',
  'import type { platform } from "node:os";',
  'import { platform as host } from "node:os"; const platform = () => "win32";',
])("ignores unrelated platform calls after %s", (setup) => {
  expect(
    isWindowsX64GatedTestSource(
      `${setup} it.runIf(platform() === "win32")("win",()=>{});`,
    ),
  ).toBe(false);
});

it("recognizes Windows x64 gates using named process imports", () => {
  expect(
    isWindowsX64GatedTestSource(
      'import { platform, arch as cpu } from "process"; it.runIf(platform === "win32" && cpu === "x64")("win",()=>{});',
    ),
  ).toBe(true);
  expect(
    isWindowsX64GatedTestSource(
      'import { "platform" as host, "arch" as cpu } from "node:process"; it.runIf(host === "win32" && cpu === "x64")("win",()=>{});',
    ),
  ).toBe(true);
  expect(
    isWindowsX64GatedTestSource(
      'import { platform } from "node:os"; it.runIf(platform === "win32")("other",()=>{});',
    ),
  ).toBe(false);
});

it("requires stable case arrays on both sides of a Windows gate", () => {
  const gate = (setup: string) =>
    isWindowsX64GatedTestSource(
      [
        'const windows = ["case"]; const empty: string[] = [];',
        'const rows = process.platform === "win32" ? windows : empty;',
        setup,
        'it.for(rows)("%s", () => {});',
      ].join("\n"),
    );
  expect(gate("")).toBe(true);
  expect(gate("const count = rows.length;")).toBe(true);
  expect(gate("const alias = rows; if (alias.length) log(alias.length);")).toBe(
    true,
  );
  expect(gate("rows.length = 0;")).toBe(false);
  expect(gate("rows.length--;")).toBe(false);
  expect(gate("delete rows.length;")).toBe(false);
  expect(gate("[rows.length] = [0];")).toBe(false);
  expect(gate("windows.pop();")).toBe(false);
  expect(gate("function clear() { windows.pop(); }")).toBe(false);
  expect(gate('empty.push("portable");')).toBe(false);
  expect(gate("const alias = rows; alias.length = 0;")).toBe(false);
});

it.each([
  "test.concurrent.for",
  "it.sequential.each",
  "cliTest.for",
  "workspaceCliTest.concurrent.for",
])("recognizes stable Windows case tables registered by %s", (consumer) => {
  const gate = (setup: string) =>
    isWindowsX64GatedTestSource(
      [
        'const rows = process.platform === "win32" ? ["case"] : [];',
        setup,
        `${consumer}(rows)("%s", () => {});`,
      ].join("\n"),
    );
  expect(gate("")).toBe(true);
  expect(gate("type Row = (typeof rows)[number];")).toBe(true);
  expect(gate("type Row = (typeof rows)[number]; rows.pop();")).toBe(false);
  expect(gate("rows.pop();")).toBe(false);
  expect(gate("unknown.each(rows);")).toBe(false);
});

it("excludes helper and test bodies only from Windows registration", () => {
  const gate = 'it.runIf(process.platform === "win32")("Windows", () => {});';
  const nested = `function helper() { ${gate} }
    it("portable", () => { ${gate} });`;
  expect(isWindowsX64GatedTestSource(nested)).toBe(false);
  expect(
    isWindowsX64GatedTestSource(`${nested}
      describe("suite", () => { ${gate} });`),
  ).toBe(true);
  expect(
    isDarwinGatedTestSource(
      'function helper() { it.runIf(process.platform === "darwin")("macOS", () => {}); }',
    ),
  ).toBe(true);
});

it("recognizes Windows suites sharing a read-only table with a test", () => {
  expect(
    isWindowsX64GatedTestSource(
      [
        'const rows = ["case"];',
        'it.each(rows)("portable %s", () => {});',
        'describe.for(rows)("%s", () => {',
        '  it.runIf(process.platform === "win32")("Windows", () => {});',
        "});",
      ].join("\n"),
    ),
  ).toBe(true);
});

import { appendFileSync, writeFileSync } from "node:fs";
import { matchesGlob } from "node:path";

import {
  BUILT_TEST_PROJECTS,
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import { planChanges } from "./change-plan.mjs";
import { gitRepository } from "./git-repository.mjs";
import { CI_FLAGS as flags, CI_LANES, testShardJob } from "./lanes.mjs";
import {
  CI_CHANGE_SCOPE_TEST,
  CI_TEST_SELECTION_TEST,
  CURATED_WINDOWS_TEST,
  SELECTION_TEST_FIXTURES,
} from "./scopes.mjs";
import { summaryTextLine } from "./summary-text.mjs";
import { SELECTION_CAP, linuxX64TestShards } from "./test-selection.mjs";

const builtTestPatterns = BUILT_TEST_PROJECTS.flatMap(({ include }) => include);

function testCheckout(rules, files = []) {
  if (files.some((path) => !/^(src|tests)\/[\w./-]+\.test\.ts$/u.test(path)))
    return "";
  return JSON.stringify(
    [...rules, ...files.map((path) => "/" + path)].join("\n"),
  );
}

async function providerCoverageTests(selected) {
  const references = new Set();
  if (
    selected === undefined ||
    selected.includes("tests/conformance/providerCapabilityConformance.test.ts")
  ) {
    const { PROVIDER_CAPABILITY_CONFORMANCE } =
      await import("../../tests/conformance/providerCapabilityCases.ts");
    for (const entry of Object.values(PROVIDER_CAPABILITY_CONFORMANCE))
      for (const path of entry.cases ?? []) references.add(path);
  }
  if (
    selected === undefined ||
    selected.includes("tests/evaluation/providerLifecycleCoverage.test.ts")
  ) {
    const { PROVIDER_LIFECYCLE_COVERAGE } =
      await import("../../tests/support/providerLifecycleCoverage.ts");
    for (const { stages } of Object.values(PROVIDER_LIFECYCLE_COVERAGE))
      for (const stage of Object.values(stages))
        if (stage.kind === "covered")
          for (const { path } of stage.tests) references.add(path);
  }
  return [...references];
}

async function sourceTestCheckout() {
  return testCheckout(
    builtTestPatterns.map((pattern) => "!/" + pattern),
    (await providerCoverageTests()).filter((path) => path.startsWith("tests/")),
  );
}

function workflowCheckoutTests(files, listTests) {
  const testsIn = ({ paths }) =>
    paths.filter(
      (pattern) => pattern.startsWith("tests/") || pattern.endsWith(".test.ts"),
    );
  const patterns = [];
  if (files.includes(CI_CHANGE_SCOPE_TEST))
    patterns.push(
      ...testsIn(CI_LANES.reverse_tools),
      ...testsIn(CI_LANES.packet_capture),
      ...testsIn(CI_LANES.rizin_provider),
    );
  if (files.includes(CURATED_WINDOWS_TEST))
    patterns.push(
      ...testsIn(CI_LANES.package),
      ...CI_LANES.package.earlyInputs,
      "tests/evaluation/package/**/*.test.ts",
    );
  if (!patterns.length) return [];
  const rules = patterns.map((pattern) => ({
    pattern,
    prefix: pattern.split(/[*?[{(!]/u, 1)[0],
  }));
  return listTests().filter((path) =>
    rules.some(
      ({ pattern, prefix }) =>
        path.startsWith(prefix) && matchesGlob(path, pattern),
    ),
  );
}

async function selectedTestCheckout(files, listTests) {
  const inputs = new Set(files);
  if (inputs.has(CI_TEST_SELECTION_TEST))
    for (const path of Object.values(SELECTION_TEST_FIXTURES)) inputs.add(path);
  for (const path of await providerCoverageTests(files)) inputs.add(path);
  for (const path of workflowCheckoutTests(files, listTests)) inputs.add(path);
  return testCheckout(["!/**/*.test.ts"], [...inputs]);
}

async function testCheckouts(plan, repository, windowsCandidates) {
  const { tier, code, testSelection } = plan;
  let tests;
  const listTests = () =>
    (tests ??= repository
      .listFiles("HEAD", ["src", "tests"])
      .filter((path) => path.endsWith(".test.ts")));
  const checkouts = {
    test_shard_checkout: "",
    test_source_checkout: "",
    test_report_checkout: "",
    test_x64_checkout: "",
    test_windows_checkout: "",
  };
  if (windowsCandidates.mode === "selected") {
    const { files } = windowsCandidates;
    if (
      (plan.package || files.length > 0) &&
      (files.length === 0 || repository.regularFilesAtHead(files))
    )
      checkouts.test_windows_checkout = await selectedTestCheckout(
        plan.package ? [CURATED_WINDOWS_TEST, ...files] : files,
        listTests,
      );
  }
  if (tier !== "fast" || !code) return checkouts;
  if (testSelection.mode === "full") {
    const checked = workflowCheckoutTests(
      [CI_CHANGE_SCOPE_TEST, CURATED_WINDOWS_TEST],
      listTests,
    );
    checkouts.test_shard_checkout = testCheckout(
      ["!/**/*.test.ts", ...builtTestPatterns.map((pattern) => "/" + pattern)],
      checked.filter((path) => projectForTest(path).group === "source"),
    );
    checkouts.test_source_checkout = await sourceTestCheckout();
    checkouts.test_x64_checkout = testCheckout(
      ["!/**/*.test.ts"],
      LINUX_X64_BUILT_TEST_FILES,
    );
    return checkouts;
  }
  const { files } = testSelection;
  const report = testCheckout(["!/src/*/", "!/tests/*/"], files);
  if (!report || !repository.regularFilesAtHead(files)) return checkouts;
  checkouts.test_report_checkout = report;
  checkouts.test_shard_checkout = await selectedTestCheckout(files, listTests);
  return checkouts;
}

const repository = gitRepository(process.cwd(), {
  prefetch: process.env.CI_PREFETCH_SOURCES === "true",
});
const plan = planChanges(
  {
    event: process.env.GITHUB_EVENT_NAME,
    full: process.env.CI_FULL === "true",
    skipFull: process.env.CI_SKIP_FULL === "true",
    pushWarmOnly: process.env.CI_PUSH_WARM_ONLY === "true",
    scheduleFast: process.env.CI_SCHEDULE_FAST === "true",
    base: process.env.BASE_SHA,
    head: process.env.HEAD_SHA,
    commentMerge: process.env.CI_COMMENT_MERGE,
    baselineReason: process.env.BASELINE_REASON,
  },
  repository,
);
const {
  tier,
  matrix,
  reasons,
  testSelection,
  testShards,
  typedLintFiles,
  windowsTestFiles,
} = plan;
// Candidate files are diagnostic only. Keep them out of the active selection
// output shared by every test job and by the required gate.
const { shadowFiles, ...activeSelection } = testSelection;
let recordedShadow = false;
if (
  shadowFiles &&
  process.env.CI_RECORD_TEST_SHADOW === "true" &&
  process.env.GITHUB_SHA
) {
  try {
    writeFileSync(
      repository.gitPath("test-selection-shadow.json"),
      JSON.stringify({
        version: 1,
        sha: process.env.GITHUB_SHA,
        files: shadowFiles,
      }),
      { flag: "wx" },
    );
    recordedShadow = true;
  } catch (error) {
    console.warn("Could not record the test selection prediction:", error);
  }
}
const selected = Object.fromEntries(flags.map((flag) => [flag, plan[flag]]));
const windowsCandidates =
  windowsTestFiles.length > SELECTION_CAP
    ? {
        version: activeSelection.version,
        mode: "full",
        reason: "Windows test candidates exceed the selection cap",
      }
    : {
        version: activeSelection.version,
        mode: "selected",
        reason: "Affected Windows test candidates",
        files: windowsTestFiles,
        shards: 1,
      };
if (process.env.GITHUB_OUTPUT)
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries({
      ...selected,
      tier,
      matrix: JSON.stringify(matrix),
      test_selection: JSON.stringify(activeSelection),
      windows_suites: JSON.stringify(plan.windowsSuites),
      windows_test_candidates: windowsTestFiles.length
        ? JSON.stringify(windowsCandidates)
        : "",
      confirm_apple_tests: plan.appleTestFiles.length > 0,
      apple_test_selection: plan.appleTestFiles.length
        ? JSON.stringify({
            version: activeSelection.version,
            mode: "selected",
            reason: "Tests that may be gated to macOS",
            files: plan.appleTestFiles,
            shards: 1,
          })
        : "",
      apple_suites: JSON.stringify(plan.appleSuites),
      advertised_schema_checks: plan.advertisedSchemaChecks,
      test_shadow: recordedShadow,
      test_mode: testSelection.mode,
      test_shards: JSON.stringify(testShards),
      ...(await testCheckouts(plan, repository, windowsCandidates)),
      test_x64_shards: JSON.stringify(linuxX64TestShards(tier, testSelection)),
      test_shard_job: testShardJob(
        process.env.GITHUB_EVENT_NAME,
        tier,
        testSelection.mode,
      ),
      typed_lint_files: JSON.stringify(typedLintFiles),
    })
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Selected CI lanes (${tier})\n\n${flags.filter((flag) => selected[flag]).join(", ") || "Formatting only"}\n\n${reasons.map(summaryTextLine).join("\n\n")}\n\nPortable tests (${testSelection.mode}): ${summaryTextLine(testSelection.reason)}\n`,
  );
console.log(JSON.stringify({ ...plan, testSelection: activeSelection }));

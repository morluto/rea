import { appendFileSync, writeFileSync } from "node:fs";

import {
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import { planChanges } from "./change-plan.mjs";
import { gitRepository } from "./git-repository.mjs";
import { CI_FLAGS as flags, testShardJob } from "./lanes.mjs";
import { summaryTextLine } from "./summary-text.mjs";
import { SELECTION_CAP, linuxX64TestShards } from "./test-selection.mjs";

async function sourceTestCheckout() {
  const { PROVIDER_CAPABILITY_CONFORMANCE } =
    await import("../../tests/conformance/providerCapabilityCases.ts");
  const { PROVIDER_LIFECYCLE_COVERAGE } =
    await import("../../tests/support/providerLifecycleCoverage.ts");
  const references = new Set(
    Object.values(PROVIDER_CAPABILITY_CONFORMANCE).flatMap(
      (entry) => entry.cases ?? [],
    ),
  );
  for (const { stages } of Object.values(PROVIDER_LIFECYCLE_COVERAGE))
    for (const stage of Object.values(stages))
      if (stage.kind === "covered")
        for (const { path } of stage.tests) references.add(path);
  const tests = [...references].filter((path) => path.startsWith("tests/"));
  if (tests.some((path) => !/^[\w./-]+\.test\.ts$/u.test(path))) return "";
  return JSON.stringify(
    [
      "!/tests/acceptance/**/*.test.ts",
      "!/tests/boundary/**/*.test.ts",
      "!/tests/process-global/**/*.test.ts",
      ...tests.map((path) => `/${path}`),
    ].join("\n"),
  );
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
const separateGroup = (group) =>
  tier === "fast" &&
  (testSelection.mode === "full" ||
    testSelection.files.every((path) => projectForTest(path).group === group));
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
      test_shards_built_only: separateGroup("built"),
      test_source_checkout:
        plan.code && separateGroup("source") ? await sourceTestCheckout() : "",
      test_x64_shards: JSON.stringify(linuxX64TestShards(tier, testSelection)),
      test_report_checkout:
        tier === "fast" &&
        testSelection.mode === "selected" &&
        testSelection.files.every((path) =>
          /^(src|tests)\/[\w./-]+\.test\.ts$/u.test(path),
        ) &&
        repository.regularFilesAtHead(testSelection.files)
          ? JSON.stringify(
              [
                "!/src/*/",
                "!/tests/*/",
                ...testSelection.files.map((path) => `/${path}`),
              ].join("\n"),
            )
          : "",
      test_x64_checkout:
        tier === "fast" && testSelection.mode === "full"
          ? JSON.stringify(
              [
                "!/**/*.test.ts",
                ...LINUX_X64_BUILT_TEST_FILES.map((path) => `/${path}`),
              ].join("\n"),
            )
          : "",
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

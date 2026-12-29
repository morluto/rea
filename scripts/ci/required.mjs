import { readFileSync } from "node:fs";
import { win32 } from "node:path";

import { CI_FLAGS, CI_LANES, testShardJob } from "./lanes.mjs";
import { recordQualification } from "./qualification.mjs";
import { isGitHubId } from "./workflow-run.mjs";

const jobs = JSON.parse(process.env.CI_JOBS);
const outputs = jobs?.changes?.outputs;
if (!["fast", "full", "reused", "warm"].includes(outputs?.tier))
  throw new Error(
    "CI classification requires a valid tier: fast, full, reused, or warm",
  );
const invalidFlags = CI_FLAGS.filter(
  (flag) => outputs[flag] !== "true" && outputs[flag] !== "false",
);
if (invalidFlags.length)
  throw new Error(
    `CI classification requires explicit true/false scope outputs: ${invalidFlags.join(", ")}`,
  );
const selectedScopes = CI_FLAGS.filter((flag) => outputs[flag] === "true");
const reused = outputs.tier === "reused";
const warm = outputs.tier === "warm";
if (
  warm &&
  (process.env.GITHUB_EVENT_NAME !== "push" ||
    selectedScopes.length !== 1 ||
    selectedScopes[0] !== "code")
)
  throw new Error(
    "Warm main-push tier is only valid on push events with code-only cache warming",
  );
if (
  reused &&
  (process.env.GITHUB_EVENT_NAME !== "schedule" ||
    !isGitHubId(process.env.GITHUB_RUN_ID) ||
    typeof outputs.qualification_run_id !== "string" ||
    outputs.qualification_run_id === process.env.GITHUB_RUN_ID ||
    !isGitHubId(outputs.qualification_run_id) ||
    selectedScopes.length !== 0)
)
  throw new Error(
    "Reused qualification requires a scheduled admission receipt and no selected lanes",
  );
if (
  process.env.GITHUB_EVENT_NAME === "schedule" &&
  outputs.tier === "fast" &&
  outputs.code !== "true"
)
  throw new Error(
    "Scheduled fast sweep requires the complete portable test suite before issuing a receipt",
  );
if (outputs.tier === "full" && selectedScopes.length !== CI_FLAGS.length)
  throw new Error("Full qualification requires every canonical CI scope");
const testMode = outputs.test_mode;
if (
  !["full", "selected"].includes(testMode) ||
  (testMode === "selected" &&
    (outputs.tier !== "fast" ||
      process.env.GITHUB_EVENT_NAME !== "pull_request" ||
      outputs.code !== "true"))
)
  throw new Error(
    "CI classification requires a valid test mode: full, or selected on a fast pull request",
  );
const required = reused
  ? ["changes"]
  : warm
    ? ["changes", "static", "build"]
    : ["changes", "static"];
if (outputs.tier === "full") required.push("static-deep");
if (!warm)
  for (const scope of selectedScopes) {
    if (
      scope === "apple" &&
      outputs.tier === "fast" &&
      process.env.GITHUB_EVENT_NAME === "pull_request" &&
      outputs.confirm_apple_tests === "true" &&
      jobs.build?.result === "success" &&
      jobs.build.outputs?.apple_test_gate === "false"
    )
      continue;
    required.push(
      ...((testMode === "selected" && CI_LANES[scope].selectedTests) ||
        CI_LANES[scope].required[outputs.tier]),
    );
  }
const matrix = testShardJob(
  process.env.GITHUB_EVENT_NAME,
  outputs.tier,
  testMode,
  outputs.test_shard_job === "test-shard-source" &&
    outputs.package === "false" &&
    outputs.apple === "false",
);
if (outputs.test_shard_job !== undefined && outputs.test_shard_job !== matrix)
  throw new Error(`CI classification requires test shard job ${matrix}`);
const failed = [...new Set(required)]
  .map((name) => (name === "test-shard" ? matrix : name))
  .filter((name) => jobs[name]?.result !== "success");
for (const [name, job] of Object.entries(jobs)) {
  if (["failure", "cancelled"].includes(job.result) && !failed.includes(name))
    failed.push(name);
}
if (failed.length)
  throw new Error(`CI lanes did not pass: ${failed.join(", ")}`);
const pendingWindowsTests = jobs.test?.outputs?.windows_test_files;
if (pendingWindowsTests) {
  if (
    testMode !== "selected" ||
    jobs.build?.outputs?.windows_curated !== "true" ||
    jobs["windows-curated"]?.result !== "success"
  )
    throw new Error(
      "Windows test coverage requires a successful selected lane",
    );
  const expected = JSON.parse(pendingWindowsTests);
  if (!Array.isArray(expected) || !expected.length)
    throw new Error("Missing selected Windows test files");
  const report = JSON.parse(
    readFileSync(".cache/ci-windows-test-report/test-timings.json", "utf8"),
  );
  if (
    report.version !== 1 ||
    report.success !== true ||
    (report.reason !== undefined && report.reason !== "passed") ||
    (report.unhandledErrors !== undefined && report.unhandledErrors !== 0) ||
    typeof report.root !== "string" ||
    !win32.isAbsolute(report.root) ||
    !Array.isArray(report.files) ||
    report.files.some(
      (file) =>
        typeof file?.name !== "string" ||
        file.name.length === 0 ||
        !["passed", "skipped"].includes(file.state),
    )
  )
    throw new Error("Invalid Windows test coverage report");
  const statesByPath = new Map();
  const seenPaths = new Set();
  for (const { name, state } of report.files) {
    const path = win32
      .relative(report.root, win32.resolve(report.root, name))
      .replaceAll("\\", "/");
    const identity = path.toLowerCase();
    if (seenPaths.has(identity))
      throw new Error(
        "Duplicate Windows test coverage for " + JSON.stringify(path),
      );
    seenPaths.add(identity);
    statesByPath.set(identity, state);
  }
  const missing = expected.filter(
    (file) =>
      typeof file !== "string" ||
      statesByPath.get(file.toLowerCase()) !== "passed",
  );
  if (missing.length)
    throw new Error(
      "Selected tests did not pass on Windows: " + missing.join(", "),
    );
}
console.log("Every selected CI lane passed");
if (reused)
  console.log(
    `Qualification reused from run ${outputs.qualification_run_id}; no fresh provider observation`,
  );
if (
  (outputs.tier === "full" ||
    (process.env.GITHUB_EVENT_NAME === "schedule" &&
      outputs.tier === "fast")) &&
  process.env.CI_QUALIFICATION_DIRECTORY
)
  recordQualification(process.env.CI_QUALIFICATION_DIRECTORY, outputs.tier);

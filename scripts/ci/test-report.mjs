import { execFileSync } from "node:child_process";
import {
  appendFile,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { compareSelectionShadow } from "./selection-shadow.mjs";
import { summaryCell, summaryTextLine } from "./summary-text.mjs";
import { parseTestSelection } from "./test-selection.mjs";

function parseTimingReport(contents) {
  const report = JSON.parse(contents);
  if (report === null || typeof report !== "object" || Array.isArray(report))
    throw new Error("Invalid test-timings.json, expected an object");
  const issues = [];
  if (report.version !== 1) issues.push("version must be 1");
  if (typeof report.success !== "boolean")
    issues.push("success must be a boolean");
  if (report.reason !== undefined && typeof report.reason !== "string")
    issues.push("reason must be a string");
  if (
    report.unhandledErrors !== undefined &&
    (!Number.isSafeInteger(report.unhandledErrors) ||
      report.unhandledErrors < 0)
  )
    issues.push("unhandledErrors must be a nonnegative safe integer");
  if (!Array.isArray(report.files)) issues.push("files must be an array");
  else
    report.files.forEach((file, index) => {
      if (file === null || typeof file !== "object" || Array.isArray(file)) {
        issues.push(`files[${index}] must be an object`);
        return;
      }
      if (typeof file.name !== "string" || !file.name)
        issues.push(`files[${index}].name must be a nonempty string`);
      if (!Number.isFinite(file.durationMs) || file.durationMs < 0)
        issues.push(
          `files[${index}].durationMs must be a finite nonnegative number`,
        );
      if (file.state !== undefined && typeof file.state !== "string")
        issues.push(`files[${index}].state must be a string`);
    });
  if (issues.length)
    throw new Error(`Invalid test-timings.json\n${issues.join("\n")}`);
  return report;
}

const root = process.cwd();
const checkoutRoot = `${await realpath(root)}${sep}`;
const readSkippedSource = async (name) => {
  const target = await realpath(join(root, name));
  if (!target.startsWith(checkoutRoot))
    throw new Error(`Skipped test source is outside the checkout: ${name}`);
  return readFile(target, "utf8");
};
const historyDirectory = join(root, ".cache/ci-test-history");
const historyPath = join(historyDirectory, "test-results.json");
const windowsSelectionDirectory = join(root, ".cache");
const windowsSelectionPath = join(
  windowsSelectionDirectory,
  "ci-windows-test-files.json",
);
await rm(historyPath, { force: true });
await rm(windowsSelectionPath, { force: true });
const report = parseTimingReport(await readFile("test-timings.json", "utf8"));

const files = report.files.map(({ name, durationMs, state }) => {
  const path = relative(root, resolve(root, name));
  if (
    path === "" ||
    path === ".." ||
    path.startsWith(".." + sep) ||
    isAbsolute(path)
  )
    throw new Error(`Test report path is outside the checkout: ${name}`);
  return { name: path.split(sep).join("/"), durationMs, state };
});
const groupResults = [
  process.env.SHARD_RESULT,
  ...(process.env.SOURCE_REQUIRED === "true"
    ? [process.env.SOURCE_RESULT]
    : []),
];
const groupsCompleted = groupResults.every((state) =>
  ["success", "failure"].includes(state),
);
const failedFiles = files
  .filter(({ state }) => state === "failed")
  .map(({ name }) => name)
  .sort();
const verifyInventory = process.env.CI_VERIFY_TEST_INVENTORY === "true";
const incompleteFiles = files.filter(({ state }) =>
  state === undefined
    ? verifyInventory
    : !["passed", "failed", "skipped"].includes(state),
);
const workflowPassed =
  groupResults.every((state) => state === "success") &&
  process.env.MERGE_RESULT === "success";
const passed =
  workflowPassed &&
  report.success &&
  (report.reason === undefined || report.reason === "passed") &&
  incompleteFiles.length === 0 &&
  failedFiles.length === 0 &&
  (report.unhandledErrors ?? 0) === 0;
const selection = process.env.CI_TEST_SELECTION
  ? parseTestSelection(process.env.CI_TEST_SELECTION)
  : undefined;
const selected = selection?.mode === "selected";
const expected = !verifyInventory
  ? []
  : selected
    ? selection.files
    : execFileSync("git", ["ls-files", "-z", "--", "src", "tests"], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      })
        .split("\0")
        .filter((path) => path.endsWith(".test.ts"));
const skippedFiles = files.filter(({ state }) => state === "skipped");
const windowsSelected = process.env.CI_WINDOWS_SELECTED === "true";
let macosOnlySelection = false;
let windowsTestFiles = [];
if (passed && verifyInventory) {
  const actual = files.map(({ name }) => name);
  if (actual.length === 0)
    throw new Error("No portable test modules were reported");
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = expected.filter((path) => !actualSet.has(path));
  const unexpected = actual.filter((path) => !expectedSet.has(path));
  if (missing.length || unexpected.length || actualSet.size !== actual.length)
    throw new Error(
      `Incomplete ${selected ? "selected" : "portable"} test inventory: ${JSON.stringify({ missing, unexpected, duplicateFiles: actual.length - actualSet.size })}`,
    );
  if (skippedFiles.length === files.length) {
    if (!selected) throw new Error("Every portable test module was skipped");
    const { isDarwinGatedTestSource } =
      await import("./darwin-gated-tests.mjs");
    const gated = await Promise.all(
      files.map(async ({ name }) =>
        isDarwinGatedTestSource(await readSkippedSource(name)),
      ),
    );
    const appleSelected = process.env.CI_APPLE_SELECTED === "true";
    macosOnlySelection = appleSelected && gated.every(Boolean);
    if (!macosOnlySelection) {
      if (!windowsSelected)
        throw new Error("Every portable test module was skipped");
      windowsTestFiles = actual.filter(
        (_, index) => !appleSelected || !gated[index],
      );
    }
  } else if (selected && skippedFiles.length > 0) {
    const { isWindowsX64GatedTestSource } =
      await import("./darwin-gated-tests.mjs");
    const gated = await Promise.all(
      skippedFiles.map(async ({ name }) =>
        isWindowsX64GatedTestSource(await readSkippedSource(name)),
      ),
    );
    windowsTestFiles = skippedFiles
      .filter((_, index) => gated[index])
      .map(({ name }) => name);
    if (windowsTestFiles.length > 0 && !windowsSelected)
      throw new Error(
        "Selected Windows tests require a Windows lane: " +
          windowsTestFiles.join(", "),
      );
  }
  if (windowsTestFiles.length > 0) {
    await mkdir(windowsSelectionDirectory, { recursive: true });
    await writeFile(windowsSelectionPath, JSON.stringify(windowsTestFiles), {
      flag: "wx",
    });
  }
}
const publishesHistory = passed && !selected;
const failureListLimit = 20;
const failureDetails = [];
if (!passed) {
  failureDetails.push(`Failed test modules reported: ${failedFiles.length}.`);
  if (incompleteFiles.length)
    failureDetails.push(
      `Incomplete or unrecognized test module states reported: ${incompleteFiles.length}.`,
    );
  for (const name of failedFiles.slice(0, failureListLimit))
    failureDetails.push(`- ${JSON.stringify(name)}`);
  if (failedFiles.length > failureListLimit)
    failureDetails.push(
      `… ${failedFiles.length - failureListLimit} more in the test report.`,
    );
  if (report.unhandledErrors !== undefined)
    failureDetails.push(
      `Unhandled Vitest errors reported: ${report.unhandledErrors}.`,
    );
}
const shadowNotes = [];
if (
  process.env.CI_COMPARE_TEST_SHADOW === "true" &&
  verifyInventory &&
  !selected
) {
  try {
    const resultPath = "test-selection-comparison.json";
    await rm(resultPath, { force: true });
    const prediction = JSON.parse(
      await readFile(
        ".cache/ci-test-shadow/test-selection-shadow.json",
        "utf8",
      ),
    );
    const comparison = compareSelectionShadow(
      prediction,
      process.env.GITHUB_SHA,
      expected,
      files,
    );
    await writeFile(resultPath, JSON.stringify(comparison), { flag: "wx" });
    shadowNotes.push(
      "### Affected-test prediction",
      "",
      `Reported ${comparison.observedCandidates} of ${comparison.candidates} predicted files. Full-suite inventory: ${comparison.completeInventory ? "complete" : "partial"}.`,
      `Observed failing files inside the prediction: ${comparison.capturedFailures.length}. Outside: ${comparison.missedFailures.length}.`,
      "",
    );
  } catch (error) {
    console.warn("Test selection shadow unavailable:", error);
    shadowNotes.push("Affected-test prediction unavailable.", "");
  }
}
const summary = [
  groupsCompleted
    ? "## Merged test diagnostics"
    : "## Partial test diagnostics",
  "",
  ...(selection
    ? [
        `Portable tests: ${selected ? `${selection.files.length} selected files` : "complete suite"}. ${summaryTextLine(selection.reason)}.`,
        "",
      ]
    : []),
  `Shard result: ${process.env.SHARD_RESULT ?? "unknown"}; merge result: ${process.env.MERGE_RESULT ?? "unknown"}.`,
  ...(process.env.SOURCE_REQUIRED === "true"
    ? [`Source result: ${process.env.SOURCE_RESULT ?? "unknown"}.`]
    : []),
  ...(failureDetails.length > 0
    ? ["", "```text", ...failureDetails, "```", ""]
    : []),
  ...shadowNotes,
  `Skipped test modules: ${skippedFiles.length}. Their skip reasons and required coverage are not established by this report.`,
  ...(macosOnlySelection
    ? [
        "Every selected module is gated to macOS; the selected macOS lane runs them.",
      ]
    : []),
  ...(windowsTestFiles.length
    ? [
        "The required gate will verify Windows execution for " +
          windowsTestFiles.length +
          " selected modules skipped here.",
      ]
    : []),
  ...(skippedFiles.length ? [""] : []),
  ...skippedFiles.map(({ name }) => `- ${summaryCell(name)}`),
  "",
  publishesHistory
    ? "Successful timing history is available."
    : "This report is diagnostic only and is not a successful timing baseline.",
  "",
  "Durations include tests and hooks, worker preparation, environment, imports, and setup. They are scheduling weights, not summed workflow wall time.",
  "",
  "| Slowest file | Duration (ms) |",
  "| --- | ---: |",
  ...files
    .toSorted((left, right) => right.durationMs - left.durationMs)
    .slice(0, 20)
    .map(({ name, durationMs }) => `| ${summaryCell(name)} | ${durationMs} |`),
  "",
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (failureDetails.length > 0) console.log(failureDetails.join("\n"));
} else console.log(summary);

if (workflowPassed && !passed)
  throw new Error("Merged test report does not confirm successful tests");

if (publishesHistory) {
  await mkdir(historyDirectory, { recursive: true });
  await writeFile(
    historyPath,
    JSON.stringify({
      version: 1,
      success: true,
      files: files.map(({ name, durationMs }) => ({ name, durationMs })),
    }),
  );
}

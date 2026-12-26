import { readFile } from "node:fs/promises";

async function readCoverage(path, classify) {
  try {
    const report = JSON.parse(await readFile(path, "utf8"));
    return report?.schemaVersion === 1 ? classify(report) : "unavailable";
  } catch {
    return "unavailable";
  }
}

function prHealthCoverage({ scan }) {
  if (scan?.status === "complete") return "available";
  return scan?.status === "partial" &&
    (scan.pullRequestPages > 0 || scan.workflowRunPages > 0)
    ? "partial"
    : "unavailable";
}

function jobTimingsCoverage({ coverage, errors, selection }) {
  if (
    !Array.isArray(coverage?.workflowsQueried) ||
    !coverage.workflowsQueried.length ||
    !Array.isArray(selection?.workflows) ||
    !Array.isArray(errors) ||
    !Number.isSafeInteger(coverage.selectedRuns) ||
    coverage.selectedRuns < 0 ||
    !Number.isSafeInteger(coverage.collectedRuns) ||
    coverage.collectedRuns < 0
  )
    return "unavailable";
  return coverage.workflowsQueried.length < selection.workflows.length ||
    coverage.collectedRuns < coverage.selectedRuns ||
    errors.length > 0
    ? "partial"
    : "available";
}

const [health, timings] = await Promise.all([
  readCoverage(".cache/ci-pr-health/report.json", prHealthCoverage),
  readCoverage(".cache/ci-job-timings/batch-manifest.json", jobTimingsCoverage),
]);
const message = `CI telemetry coverage: PR health is ${health}; job timings are ${timings}.`;

if (health === "unavailable" && timings === "unavailable") {
  process.stdout.write(`::error::${message}\n`);
  process.exitCode = 1;
} else if (health !== "available" || timings !== "available") {
  process.stdout.write(`::warning::${message}\n`);
} else {
  process.stdout.write(`${message}\n`);
}

import { expect } from "vitest";

import { processTest } from "../../support/process/processFixture.js";

processTest(
  "Ghidra verifier reports preserve cleanup failures and retained observations",
  async ({ processes }) => {
    const source = `import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const helperUrl = pathToFileURL(resolve("scripts/lib/ghidra-retained-workspace.mjs")).href;
const substitute = "data:text/javascript," + encodeURIComponent(\`
export async function completeVerifierRun(run) {
  if (globalThis.__reaReportStage === "run") throw new Error("run completion failed");
  return { ...run, process_lineage: { status: "verified", descendants: [] } };
}
export function assertVerifierCleanupComplete() {
  if (globalThis.__reaReportStage === "lineage") throw new Error("lineage verification failed");
}
\`);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "./verifier-run.mjs" && context.parentURL === helperUrl
      ? { url: substitute, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { finishGhidraRetainedWorkspace } = await import(helperUrl);
hooks.deregister();

const originalWrite = process.stdout.write;
const originalExitCode = process.exitCode;
const results = [];
try {
  for (const stage of ["success", "commands", "close", "run", "lineage", "release", "primary", "primary-close"]) {
    globalThis.__reaReportStage = stage;
    const primary = stage.startsWith("primary");
    const report = { status: primary ? "failed" : "verified", evidence: "retained observation" };
    if (primary) report.error = "analysis failed";
    process.exitCode = primary ? 1 : undefined;
    let output = "";
    let released = false;
    const events = [];
    process.stdout.write = (chunk) => { output += String(chunk); return true; };
    await finishGhidraRetainedWorkspace({
      workspace: {
        path: "/fixture",
        async closeEarly(cleanups) {
          events.push("close");
          for (const cleanup of cleanups) await cleanup();
          if (stage === "close" || stage === "primary-close") throw new Error("close failed");
        },
        async release() {
          events.push("release");
          if (stage === "release") throw new Error("release failed");
          released = true;
        },
      },
      commands: { async close() {
        events.push("commands");
        if (stage === "commands") throw new Error("commands failed");
      }},
      run: { run_id: "fixture-run" },
      report,
    });
    process.stdout.write = originalWrite;
    const result = JSON.parse(output);
    const failed = stage !== "success";
    assert.equal(result.evidence, "retained observation");
    assert.equal(process.exitCode, failed ? 1 : undefined, stage);
    assert.equal(released, !failed, stage);
    if (failed) assert.equal(result.retained_workspace, "/fixture", stage);
    else assert.equal(result.retained_workspace, undefined);
    if (primary) assert.equal(result.error, "analysis failed");
    if (failed && stage !== "primary") assert.ok(result.cleanup_error);
    const expected = failed ? "failed" : "verified";
    assert.equal(result.status, expected, JSON.stringify({ stage, result }));
    results.push({ stage, status: result.status, released, events });
  }
} finally {
  process.stdout.write = originalWrite;
  process.exitCode = originalExitCode;
  delete globalThis.__reaReportStage;
}
process.stdout.write(JSON.stringify({ cases: results.length, results }) + "\\n");
`;
    const result = await processes.run(process.execPath, [
      "--input-type=module",
      "--eval",
      source,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).cases).toBe(8);
  },
);

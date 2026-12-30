import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { darwinGatedTests } from "./darwin-gated-tests.mjs";
import { gitRepository } from "./git-repository.mjs";
import { parseTestSelection } from "./test-plan.mjs";
import {
  isCheckoutTest,
  testCheckout,
  testResourceRules,
} from "./test-selection.mjs";

export const requiredAppleTests = [
  "tests/acceptance/inesContainer.test.ts",
  "tests/boundary/filesystem/inesArtifact.test.ts",
  "tests/boundary/filesystem/inesCancellation.test.ts",
  "tests/boundary/providers/hopper/bridgeBootstrapCleanup.test.ts",
  "tests/boundary/providers/hopper/bridgeTargetLease.integration.test.ts",
  "tests/boundary/filesystem/installScript.test.ts",
  "tests/boundary/mcp/nativeSignatureTargetBindingMcp.test.ts",
  "src/process/capture/FilesystemSnapshot.test.ts",
  "tests/process-global/filesystemSnapshotFallbackCancellation.test.ts",
  "tests/boundary/process/directAnalysisSignals.test.ts",
  "tests/boundary/process/processCaptureLifecycle.test.ts",
  "tests/boundary/mcp/sessionMcp.test.ts",
];
const compilerPaths = [
  "src/process/",
  "tests/boundary/process/",
  "tests/process-global/",
  "tests/acceptance/setup/",
];
const compilerAvailabilityTests = new Set([
  "tests/acceptance/darwinAvailabilityMcp.test.ts",
  "tests/boundary/mcp/hostRestrictedAvailabilityMcp.test.ts",
]);

/** @param {readonly string[]} gatedTests */
function appleNativeTestInventory(gatedTests, encodedSelection = "") {
  const compiler = new Set(requiredAppleTests);
  for (const path of gatedTests) {
    if (
      compilerAvailabilityTests.has(path) ||
      compilerPaths.some((prefix) => path.startsWith(prefix))
    )
      compiler.add(path);
  }
  const packaged = gatedTests.filter((path) => !compiler.has(path));
  const selection = encodedSelection
    ? parseTestSelection(encodedSelection)
    : undefined;
  const affected =
    selection?.mode === "selected"
      ? packaged.filter((path) => selection.files.includes(path))
      : [];
  return {
    compiler: [...compiler],
    packaged: affected.length > 0 ? affected : packaged,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const phase = process.argv[2];
  const both = phase === "--github-output";
  if (!both && phase !== "compiler" && phase !== "packaged")
    throw new Error("Expected the compiler or packaged Apple test phase");
  const inventory = appleNativeTestInventory(
    darwinGatedTests(process.cwd()),
    both ? process.env.CI_TEST_SELECTION : undefined,
  );
  const phases = both ? Object.keys(inventory) : [phase];
  const lines = phases.map((name) => {
    const tests = inventory[name];
    if (tests.length === 0)
      throw new Error(`No tests were selected for the ${name} Apple phase`);
    const paths = tests.join(" ");
    return both ? `${name}=${paths}` : paths;
  });
  if (both) {
    const files = [...inventory.compiler, ...inventory.packaged];
    const regular =
      files.every(isCheckoutTest) && gitRepository().regularFilesAtHead(files);
    const rules = testResourceRules((test) => files.includes(test));
    for (const [name, tests] of Object.entries(inventory)) {
      const checkout = regular ? testCheckout(rules, tests) : "";
      lines.push(`${name}_checkout=${checkout}`);
    }
  }
  console.log(lines.join("\n"));
}

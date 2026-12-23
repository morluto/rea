import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";

it("still writes LCOV when the JSON summary output cannot be opened", async () => {
  const { createContext } = await import("@vitest/istanbul-lib-report");
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-files-reporter.mjs");
  const provider = await coverage.getProvider();
  const root = await createTestTempDirectory("rea-coverage-output-");
  await mkdir(join(root, "coverage-summary.json"));
  const context = createContext({
    coverageMap: provider.createCoverageMap(),
    dir: root,
  });

  let thrown: unknown;
  try {
    new Reporter({}).execute(context);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  await expect(access(join(root, "lcov.info"))).resolves.toBeUndefined();
});

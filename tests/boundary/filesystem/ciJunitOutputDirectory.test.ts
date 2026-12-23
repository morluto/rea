import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("creates missing directories for nested JUnit output", async () => {
  const root = await createTestTempDirectory("rea-junit-output-");
  const { default: Reporter } =
    await import("../../../scripts/ci/junit-reporter.mjs");
  const reporter = new Reporter();
  reporter.onInit({
    config: { root, outputFile: { junit: "reports/junit.xml" } },
    getProjectByName: () => undefined,
    logger: { log() {}, formatError: () => "" },
  });
  await reporter.onTestRunEnd([], []);
  expect(await readFile(join(root, "reports/junit.xml"), "utf8")).toContain(
    "<testsuites",
  );
});

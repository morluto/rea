import { join } from "node:path";
import { expect } from "vitest";
import { processTest } from "../../support/process/processFixture.js";
import { copyScriptsWithImports } from "../../support/scriptImportClosure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

processTest(
  "loads the Android fixture fetcher before build or dependency installation",
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-android-bootstrap-");
    await copyScriptsWithImports(["scripts/fixtures/android/fetch.mjs"], root);
    const entry = join(root, "scripts/fixtures/android/fetch.mjs");
    const result = await processes.run(process.execPath, [
      entry,
      "extra",
      "argument",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "Usage: npm run fixtures:android -- [DIRECTORY]",
    );
    expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  },
);

import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { processTest } from "../../support/process/processFixture.js";

processTest(
  "retains a fingerprint list wider than call arguments allow, projected directly or transferred",
  async ({ processes }) => {
    const result = await processes.run(process.execPath, [
      "--stack-size=224",
      "--import",
      "tsx",
      fileURLToPath(
        new URL(
          "./semanticFingerprintAccumulation.fixture.ts",
          import.meta.url,
        ),
      ),
    ]);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, signal: null });
  },
);

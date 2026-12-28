import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { processTest } from "../../support/process/processFixture.js";

processTest(
  "keeps source facts from lists and alias chains too large for the call stack",
  async ({ processes }) => {
    const result = await processes.run(process.execPath, [
      "--stack-size=224",
      "--import",
      "tsx",
      fileURLToPath(new URL("./wideSourceLists.fixture.ts", import.meta.url)),
    ]);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, signal: null });
  },
);

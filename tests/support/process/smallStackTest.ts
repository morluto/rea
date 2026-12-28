import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { processTest } from "./processFixture.js";

export const smallStackTest = (title: string, fixture: URL): void =>
  processTest(title, async ({ processes }) => {
    const result = await processes.run(process.execPath, [
      "--stack-size=224",
      "--import",
      "tsx",
      fileURLToPath(fixture),
    ]);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, signal: null });
  });

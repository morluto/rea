import { expect, it } from "vitest";

import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { createOwnedCommandOutputRunner } from "./OwnedCommandOutput.js";

it.each([false, true])(
  "preserves diagnostic truncation independently of an output-limit failure (%s)",
  async (diagnosticTruncated) => {
    const run = createOwnedCommandOutputRunner(
      async () => {
        throw new OwnedCommandFailure("output-limit", "Fixture output limit", {
          diagnosticTruncated,
          stdout: { text: "stdout", bytes: 6, observedBytes: 6 },
          stderr: { text: "", bytes: 0, observedBytes: 0 },
          exitCode: null,
          signal: null,
        });
      },
      () => {},
    );

    await expect(
      run("fixture", [], {
        env: {},
        signal: undefined,
        timeout: 1_000,
        maxBuffer: 64,
      }),
    ).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      stdout: "stdout",
      stdoutBytes: 6,
      outputTruncated: diagnosticTruncated,
    });
  },
);

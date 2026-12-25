import { expect, it } from "vitest";

import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { createOwnedCommandOutputRunner } from "./OwnedCommandOutput.js";

it.each([undefined, false, true])(
  "preserves diagnostic truncation independently of an output-limit failure (%s)",
  async (diagnosticTruncated) => {
    const run = createOwnedCommandOutputRunner(
      async () => {
        throw new OwnedCommandFailure("output-limit", "Fixture output limit", {
          ...(diagnosticTruncated === undefined ? {} : { diagnosticTruncated }),
          stdout: {
            text: "stdout",
            bytes: 6,
            observedBytes: diagnosticTruncated ? 20 : 6,
          },
          stderr: {
            text: "\uFFFD",
            bytes: 1,
            observedBytes: 1,
            invalidUtf8: true,
          },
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
      stderr: "\uFFFD",
      stderrBytes: 1,
      stderrInvalidUtf8: true,
      outputTruncated: diagnosticTruncated === true,
    });
  },
);

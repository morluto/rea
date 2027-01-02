import { access } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { SourceMapDecoder } from "../../../src/javascript/sourceMaps/SourceMapDecoder.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import {
  webSourceLocationArgs,
  webSourceLocationFixture,
} from "../../fixtures/webSourceLocation.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const fixture = webSourceLocationFixture();
const input = {
  text: fixture.sourceMap.text,
  url: fixture.sourceMap.url,
  path: fixture.sourceMap.file.path,
  position: webSourceLocationArgs.generated_position,
};

it.each([false, true])(
  "cancels a source-map request waiting for retained cleanup (retry fails: %s)",
  async (retryFails) => {
    const root = await PrivateRuntimeRoot.create({
      prefix: "rea-source-map-retained-cleanup-cancel-test-",
    });
    const gate = phaseGate();
    let closes = 0;
    let settleSecondClose!: () => void;
    let refuseSecondClose = retryFails;
    const secondCloseSettled = new Promise<void>((resolve) => {
      settleSecondClose = resolve;
    });
    const decoder = closedAfterTest(
      new SourceMapDecoder({
        prepareOwnership: async () => {},
        createRuntime: async () => ({
          path: root.path,
          close: async () => {
            closes += 1;
            if (closes === 1)
              throw new Error("injected runtime cleanup failure");
            if (closes === 2) {
              try {
                await gate.hold();
                if (refuseSecondClose)
                  throw new Error("injected cleanup retry failure");
              } finally {
                settleSecondClose();
              }
            }
            await root.close();
          },
        }),
        launcher: async () => {
          throw new Error("controlled launch failure");
        },
      }),
    );
    try {
      const initial = await decoder.trace(input);
      if (initial.ok) throw new Error("expected initial cleanup failure");
      expect(initial.error.cleanupIncomplete).toBe(true);
      expect(initial.error.cleanupResources).toEqual([root.path]);
      expect(closes).toBe(1);

      const controller = new AbortController();
      const reason = { caller: "cancel during retained cleanup retry" };
      const waiting = decoder.trace(input, { signal: controller.signal });
      await gate.reached(waiting, "retained cleanup retry");
      controller.abort(reason);

      const outcome = await Promise.race([
        waiting,
        nextTurn("waiting for retained cleanup retry" as const),
      ]);
      if (outcome === "waiting for retained cleanup retry")
        throw new Error(outcome);
      if (outcome.ok) throw new Error("expected cancellation during cleanup");
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(outcome.error.cause).toBe(reason);
      expect(initial.error.cleanupIncomplete).toBe(true);
      expect(closes).toBe(2);

      gate.release();
      await secondCloseSettled;
      refuseSecondClose = false;
      await decoder.close();
      expect(initial.error.cleanupIncomplete).toBe(false);
      expect(initial.error.cleanupResources).toEqual([]);
      await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      refuseSecondClose = false;
      gate.release();
      await decoder.close();
    }
  },
);

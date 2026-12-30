import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, onTestFinished } from "vitest";

import { FirmwareFileAccess } from "../../../src/firmware/FirmwareFiles.js";
import type { ArtifactResourceOwner } from "../../../src/resources/ArtifactResourceScope.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

it.each(["fileSizeCeiling", "hash", "report"] as const)(
  "honors cancellation while retrying a retained firmware close (%s)",
  async (operation) => {
    const files = new FirmwareFileAccess();
    onTestFinished(() => files.close());
    const gate = phaseGate();
    let releases = 0;
    const owner: ArtifactResourceOwner = {
      kind: "lease",
      resource: "/tmp/rea-firmware-retained",
      lease: {
        release: async () => {
          releases += 1;
          if (releases === 1)
            throw new Error("injected descriptor close failure");
          await gate.hold();
        },
      },
    };
    files.resources.retain(owner);
    const failed = await files.resources.release(owner);
    expect(failed.kind).toBe("failed");

    const waiting = new AbortController();
    const inspect = (signal: AbortSignal): Promise<unknown> =>
      operation === "fileSizeCeiling"
        ? files.fileSizeCeiling(signal)
        : operation === "hash"
          ? files.hash("unused", signal)
          : files.report("unused", "inspect_firmware_regions", signal);
    const pending = inspect(waiting.signal).catch((cause: unknown) => cause);
    try {
      const reached = gate.reached(pending, "retained cleanup retry");
      await reached;
      const reason = new Error("Cancelled during firmware cleanup retry");
      waiting.abort(reason);
      const outcome = await Promise.race([
        pending,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
      expect(outcome).toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
      });
      expect(releases).toBe(2);
      expect(files.resources.hasPending).toBe(true);
      gate.release();
      await files.retryCleanup();
      expect(files.resources.hasPending).toBe(false);
      expect(releases).toBe(2);
    } finally {
      waiting.abort();
      gate.release();
      await pending;
    }
  },
);

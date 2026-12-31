import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { interceptFileCloses } from "../../tests/support/interceptFileCloses.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { LinuxHopperPublisher } from "./LinuxHopperPublisher.js";

it.each(["physical", "caller", "node-wrapper", "producer"] as const)(
  "attributes package-family observation failure after hashing (%s)",
  async (kind) => {
    const root = await createTestTempDirectory("rea-publisher-cancellation-");
    const path = join(root, "inert-launcher");
    await writeFile(path, "inert launcher bytes");
    const controller = new AbortController();
    const reason = { caller: "stop inspection" };
    const physical = new Error("distribution inspection failed");
    const wrapped = Object.assign(
      new Error("operation aborted", { cause: reason }),
      {
        name: "AbortError",
        code: "ABORT_ERR",
      },
    );
    const publisher = closedAfterTest(
      new LinuxHopperPublisher({ HOME: root }, async () => {
        if (kind !== "producer") controller.abort(reason);
        throw kind === "physical"
          ? physical
          : kind === "caller"
            ? reason
            : kind === "node-wrapper"
              ? wrapped
              : new ExecFileOutputCancelledError(reason);
      }),
    );
    const result = await publisher.inspectLauncher(path, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      error: {
        reason: kind === "physical" ? "verification_unavailable" : "cancelled",
      },
    });
    if (result.ok) throw new Error("Expected failed observation");
    expect(result.error.cause).toBe(kind === "physical" ? physical : reason);
  },
);

it("cancels a launcher inspection while a retained launcher descriptor close is retried", async () => {
  const root = await createTestTempDirectory("rea-publisher-cancellation-");
  const path = join(root, "inert-launcher");
  await writeFile(path, "inert launcher bytes");
  const publisher = closedAfterTest(
    new LinuxHopperPublisher({}, async () => undefined),
  );
  const gate = phaseGate();
  let deny = true;
  let attempts = 0;
  const close = interceptFileCloses(async ({ close }) => {
    attempts++;
    if (deny) throw new Error("Fixture descriptor close remains unavailable");
    await gate.hold();
    return close();
  });
  let inspection:
    | ReturnType<LinuxHopperPublisher["inspectLauncher"]>
    | undefined;
  try {
    await expect(publisher.hashLauncher(path)).rejects.toMatchObject({
      reason: "cleanup_failed",
    });
    deny = false;
    const controller = new AbortController();
    const reason = { caller: "stop inspection during retained cleanup" };
    inspection = publisher.inspectLauncher(path, controller.signal);
    await gate.reached(inspection, "retained launcher descriptor close");
    controller.abort(reason);
    const outcome = await Promise.race([
      inspection,
      nextTurn("waiting for retained launcher cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome).toMatchObject({
      ok: false,
      error: { reason: "cancelled", cause: reason },
    });
    expect(attempts).toBeGreaterThan(1);
  } finally {
    gate.release();
    await inspection;
    close.mockRestore();
  }
});

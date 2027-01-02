import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { createNativeDmgSystemHost } from "../../../../src/artifacts/NativeDmgArtifactReader.js";
import { ArtifactReaderFailure } from "../../../../src/resources/ArtifactReader.js";
import * as ownedCommand from "../../../../src/process/OwnedCommand.js";
import type { ProviderProcessSupervisor } from "../../../../src/process/ProviderProcess.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";

it("cancels a DMG command waiting for retained hdiutil cleanup", async () => {
  const retry = phaseGate();
  const stop = vi.fn(async () => {
    await retry.hold();
    return { status: "verified-cleanup" } as const;
  });
  const supervisor = { stop } as unknown as ProviderProcessSupervisor;
  const failure = new ownedCommand.OwnedCommandFailure(
    "process",
    "hdiutil failed",
    null,
    "cleanup withheld",
    undefined,
    ["hdiutil process"],
    supervisor,
  );
  vi.spyOn(ownedCommand, "prepareOwnedCommand").mockResolvedValue(undefined);
  const run = vi
    .spyOn(ownedCommand, "runOwnedCommand")
    .mockRejectedValueOnce(failure);
  const host = createNativeDmgSystemHost({});
  let pending: Promise<unknown> | undefined;
  try {
    await expect(host.run(["verify", "/tmp/fixture.dmg"])).rejects.toBe(
      failure,
    );
    const controller = new AbortController();
    const reason = new Error("cancel while retained hdiutil cleanup retries");
    pending = host
      .run(["verify", "/tmp/fixture.dmg"], controller.signal)
      .catch((cause: unknown) => cause);
    await retry.reached(pending, "retained hdiutil cleanup retry");
    expect(run).toHaveBeenCalledTimes(1);
    controller.abort(reason);
    const outcome = await Promise.race([
      pending,
      nextTurn("still waiting for retained hdiutil cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    if (!(outcome instanceof ArtifactReaderFailure))
      throw new Error("Expected cancellation during retained cleanup");
    expect(outcome.reason).toBe("cancelled");
    expect(outcome.cancellation?.reason).toBe(reason);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    retry.release();
    await pending;
    await host.close?.();
  }
});

import { expect, it, vi } from "vitest";
import { createVitest } from "vitest/node";

import { systemProcessOwnershipHost } from "../../../src/process/ProcessOwnershipObservation.js";
import { closeShellStubDispatcher } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import ProcessOwnershipRunner from "../../processOwnershipRunner.js";

it("registers each available worker cleanup once across file batches", async () => {
  const root = await createTestTempDirectory("rea-worker-cleanup-");
  const vitest = await createVitest({ root, config: false, watch: false });
  const close = systemProcessOwnershipHost.close
    ? vi.spyOn(systemProcessOwnershipHost, "close").mockResolvedValue(undefined)
    : undefined;
  try {
    const runner = new ProcessOwnershipRunner(
      vitest.getRootProject().serializedConfig,
    );
    const listeners: (() => unknown)[] = [];
    runner.onCleanupWorkerContext = (listener) => listeners.push(listener);
    await runner.onBeforeRunFiles();
    await runner.onBeforeRunFiles();
    expect(listeners).toHaveLength(close ? 2 : 1);
    expect(listeners).toContain(closeShellStubDispatcher);
    for (const listener of listeners) await listener();
    if (close) expect(close).toHaveBeenCalledOnce();
  } finally {
    close?.mockRestore();
    await vitest.close();
  }
});

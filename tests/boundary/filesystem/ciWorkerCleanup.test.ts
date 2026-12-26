import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { createVitest } from "vitest/node";

it("loads the host only for cleanup and registers each callback once", async () => {
  const hostLoaded = vi.fn();
  const vitest = await createVitest(
    { config: false, watch: false, fsModuleCache: false },
    {
      plugins: [
        {
          name: "observe-worker-cleanup",
          load(id) {
            if (id.endsWith("/src/process/ProcessOwnershipObservation.ts"))
              hostLoaded();
          },
        },
      ],
    },
  );
  try {
    const { default: Runner } = await vitest.import<
      typeof import("../../processOwnershipRunner.js")
    >(resolve("tests/processOwnershipRunner.ts"));
    const runner = new Runner(vitest.getRootProject().serializedConfig);
    const listeners: (() => unknown)[] = [];
    runner.onCleanupWorkerContext = (listener) => listeners.push(listener);
    await runner.onBeforeRunFiles();
    await runner.onBeforeRunFiles();
    expect(hostLoaded).toHaveBeenCalledTimes(
      process.platform === "darwin" ? 1 : 0,
    );

    const { systemProcessOwnershipHost } = await vitest.import<
      typeof import("../../../src/process/ProcessOwnershipObservation.js")
    >(resolve("src/process/ProcessOwnershipObservation.ts"));
    expect(hostLoaded).toHaveBeenCalledOnce();
    const { closeShellStubDispatcher } = await vitest.import<
      typeof import("../../fixtures/shellStub.js")
    >(resolve("tests/fixtures/shellStub.ts"));
    const close = systemProcessOwnershipHost.close
      ? vi
          .spyOn(systemProcessOwnershipHost, "close")
          .mockResolvedValue(undefined)
      : undefined;
    try {
      expect(listeners).toHaveLength(close ? 2 : 1);
      expect(listeners).toContain(closeShellStubDispatcher);
      for (const listener of listeners) await listener();
      if (close) expect(close).toHaveBeenCalledOnce();
    } finally {
      close?.mockRestore();
    }
  } finally {
    await vitest.close();
  }
});

import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import { OwnedCommandFailure } from "../../src/process/OwnedCommand.js";
import type { ProviderProcessSupervisor } from "../../src/process/ProviderProcess.js";
import { createDeferred } from "../fixtures/deferred.js";
import {
  createArtifact,
  providerSnapshot,
} from "../support/reverseEngineeringCompositionFixtures.js";
import { TestReverseEngineeringService as ReverseEngineeringService } from "../support/reverseEngineeringService.js";
import { waitFor } from "../support/testWait.js";

type CleanupOutcome = Awaited<ReturnType<ProviderProcessSupervisor["stop"]>>;

const retainedOwner = (stop: ProviderProcessSupervisor["stop"]) => {
  const owner = { stop: vi.fn(stop) } as unknown as ProviderProcessSupervisor;
  return {
    owner,
    failure: new OwnedCommandFailure(
      "process",
      "owned command cleanup remains incomplete",
      providerSnapshot({ exitCode: null }),
      "cleanup pending",
      undefined,
      ["run-id", "pid:42"],
      owner,
    ),
  };
};

it.each(["inspect_with_objdump", "execute_rizin_command"] as const)(
  "cancels %s while a retained cleanup retry is still pending",
  async (operation) => {
    const { path } = await createArtifact();
    const stops = createDeferred<CleanupOutcome>();
    const { owner, failure } = retainedOwner(() => stops.promise);
    let launches = 0;
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        launches += 1;
        throw failure;
      },
    });
    const controller = new AbortController();
    const reason = new Error("cancel while retained cleanup retries");
    try {
      const first =
        operation === "inspect_with_objdump"
          ? await service.inspectWithObjdump({ path, operation: "symbols" })
          : await service.executeRizinCommand({ path, command: "iI" });
      expect(first).toMatchObject({
        ok: false,
        error: { cleanupIncomplete: true },
      });
      expect(owner.stop).not.toHaveBeenCalled();
      expect(launches).toBe(1);

      const running =
        operation === "inspect_with_objdump"
          ? service.inspectWithObjdump(
              { path, operation: "symbols" },
              { signal: controller.signal },
            )
          : service.executeRizinCommand(
              { path, command: "iI" },
              { signal: controller.signal },
            );
      await waitFor(() => expect(owner.stop).toHaveBeenCalledTimes(1));
      controller.abort(reason);
      const outcome = await Promise.race([
        running,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok) throw new Error("Expected cancellation");
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(outcome.error).toMatchObject({ operation, cause: reason });
      expect(launches).toBe(1);
      expect(owner.stop).toHaveBeenCalledTimes(1);

      stops.resolve({ status: "verified-cleanup" });
      await nextTurn();
      expect(await service.retryCleanup()).toEqual({ ok: true, value: null });
      expect(owner.stop).toHaveBeenCalledTimes(1);
      expect(launches).toBe(1);
    } finally {
      stops.resolve({ status: "verified-cleanup" });
      await service.close().catch(() => undefined);
    }
  },
);

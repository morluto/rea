import { expect, it } from "vitest";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import {
  AnalysisError,
  resolvedAnalysisError,
} from "../../domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { settleDoctorChecks } from "./settleDoctorChecks.js";

it.each([null, undefined])(
  "preserves a non-Error rejection (%s) ahead of plain cancellation",
  async (reason) => {
    const cancelled = new AnalysisCancelledError("doctor");
    await expect(
      settleDoctorChecks([Promise.reject(cancelled), Promise.reject(reason)]),
    ).rejects.toBe(reason);
  },
);

it("retains each cancelled check until its own cleanup finishes", async () => {
  const primary = new ProviderAdapterError("rea", "doctor");
  const machine = { cleanupReleased: false };
  const provider = { cleanupReleased: false };
  const cancelled = (resource: string, claim: { cleanupReleased: boolean }) =>
    new AnalysisCancelledError("doctor", {
      cleanup: { reason: "pending", resources: [resource] },
    }).bindCleanupReleaseClaim(claim);
  const failure: unknown = await settleDoctorChecks([
    Promise.reject(cancelled("machine", machine)),
    Promise.reject(primary),
    Promise.reject(cancelled("provider", provider)),
  ]).catch((error: unknown) => error);
  if (!(failure instanceof AnalysisError)) throw Error("Missing typed failure");
  expect(failure.cleanupResources).toEqual(["machine", "provider"]);
  provider.cleanupReleased = true;
  expect(failure.cleanupResources).toEqual(["machine"]);
  expect(failure.cleanupIncomplete).toBe(true);
  machine.cleanupReleased = true;
  expect(resolvedAnalysisError(failure)).toBe(primary);
});

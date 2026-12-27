import { expect, it } from "vitest";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { settleConcurrent } from "./settleConcurrent.js";

it.each([null, undefined])(
  "preserves a non-Error rejection (%s) ahead of plain cancellation",
  async (reason) => {
    const cancelled = new AnalysisCancelledError("doctor");
    await expect(
      settleConcurrent([Promise.reject(cancelled), Promise.reject(reason)]),
    ).rejects.toBe(reason);
  },
);

import {
  AnalysisError,
  resolvedAnalysisError,
} from "../domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

it("keeps a sibling cleanup live until release, then reveals the doctor failure", async () => {
  const primary = new ProviderAdapterError("rea", "doctor");
  const claim = { cleanupReleased: false };
  const sibling = new AnalysisCancelledError("doctor", {
    cleanup: { reason: "pending", resources: ["probe"] },
  }).bindCleanupReleaseClaim(claim);
  const failure: unknown = await settleConcurrent([
    Promise.reject(primary),
    Promise.reject(sibling),
  ]).catch((error: unknown) => error);
  if (!(failure instanceof AnalysisError)) throw Error("Missing typed failure");
  expect(failure.cleanupIncomplete).toBe(true);
  expect(failure.cleanupResources).toContain("probe");
  claim.cleanupReleased = true;
  expect(resolvedAnalysisError(failure)).toBe(primary);
});

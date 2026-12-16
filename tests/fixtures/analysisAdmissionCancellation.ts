import { expect, it } from "vitest";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../src/domain/analysisErrorCore.js";
import type { Evidence } from "../../src/domain/evidence.js";
import type { Result } from "../../src/domain/result.js";

interface AdmissionInspection {
  inspect(
    input: unknown,
    options: { readonly signal: AbortSignal },
  ): Promise<Result<Evidence, AnalysisError>>;
}

/** Exercise an already-cancelled inspection through its real service. */
export const opaqueAdmissionCancellationCases = (
  createService: (read: () => Promise<never>) => AdmissionInspection,
): void => {
  it.each([
    null,
    "caller cancellation",
    { request: "opaque caller value" },
    new Error("caller failure"),
    new AnalysisOutputError("caller_operation", "caller-owned cleanup", {
      cleanup: {
        reason: "unresolved caller resource",
        resources: ["caller resource"],
      },
    }),
  ])(
    "preserves an opaque admission cancellation reason without invoking the reader: %j",
    async (reason) => {
      const controller = new AbortController();
      controller.abort(reason);
      let calls = 0;
      const service = createService(async () => {
        calls += 1;
        throw new Error("cancelled admission must not invoke the reader");
      });
      const result = await service.inspect(null, { signal: controller.signal });
      if (result.ok) throw new Error("expected cancelled admission");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(result.error.partialObservation).toBeUndefined();
      expect(calls).toBe(0);
      if (reason instanceof AnalysisOutputError)
        expect(reason.cleanupIncomplete).toBe(true);
    },
  );
};

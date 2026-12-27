import { describe, expect, it } from "vitest";

import { runDerivedOperation } from "./runDerivedOperation.js";
import { err, ok } from "../domain/result.js";
import { EvidenceIntegrityError } from "../domain/evidenceErrors.js";
import { FUNCTION_COMPARISON_EXAMPLE } from "../contracts/functionComparisonExample.js";
import { EvidenceLedger } from "../application/investigation/EvidenceLedger.js";
import { retainAnalysisResultSources } from "../application/investigation/recordEvidenceSources.js";

const context = (
  controller: AbortController,
  notifications: unknown[] = [],
) => ({
  mcpReq: {
    signal: controller.signal,
    _meta: { progressToken: "derived-test" },
    notify: (notification: unknown) => {
      notifications.push(notification);
      return Promise.resolve();
    },
  },
});

describe("derived MCP operation boundary", () => {
  it("retains completed Evidence when cancellation wins during terminal progress delivery", async () => {
    const controller = new AbortController();
    const reason = { requested: "completed-evidence-stop" };
    const source = FUNCTION_COMPARISON_EXAMPLE.left;
    const completed = {
      evidence: FUNCTION_COMPARISON_EXAMPLE.right,
      sources: [source],
    };
    const result = await runDerivedOperation(
      {
        mcpReq: {
          ...context(controller).mcpReq,
          notify: async (notification) => {
            const message = notification.params?.message;
            if (typeof message !== "string" || !message.startsWith("complete:"))
              return;
            await Promise.resolve();
            controller.abort(reason);
          },
        },
      },
      "compare",
      () => ok(completed),
      (value) => value,
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "compare",
        cause: reason,
      },
      completedEvidence: completed.evidence,
      sourceEvidence: [source],
    });
    const ledger = new EvidenceLedger();
    const retained = retainAnalysisResultSources(
      "compare",
      ledger.record.bind(ledger),
      result,
    );
    expect(retained.ok).toBe(false);
    expect(ledger.has(source.evidence_id)).toBe(true);
    expect(retained).toMatchObject({
      ok: false,
      error: { cause: reason, partialObservation: completed.evidence },
    });
  });
});

describe("derived MCP operation progress and cancellation", () => {
  it.each(["before", "after"] as const)(
    "preserves the abort reason %s computation",
    async (stage) => {
      const controller = new AbortController();
      const reason = Object.freeze({ requested: stage });
      if (stage === "before") controller.abort(reason);
      let computed = false;
      const result = await runDerivedOperation(
        context(controller),
        "compare",
        () => {
          computed = true;
          controller.abort(reason);
          return ok("must-not-publish");
        },
      );
      expect(computed).toBe(stage === "after");
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(reason);
    },
  );

  it("emits monotonic progress with one terminal state", async () => {
    const controller = new AbortController();
    const notifications: Array<{
      params?: { progress?: number; total?: number; message?: string };
    }> = [];
    const result = await runDerivedOperation(
      context(controller, notifications),
      "compare",
      () => ok("complete"),
    );

    expect(result).toEqual({ ok: true, value: "complete" });
    const phases = notifications.map(
      ({ params }) => params?.message?.split(":", 1)[0],
    );
    expect([
      ["prepare", "complete"],
      ["prepare", "compute", "complete"],
    ]).toContainEqual(phases);
    expect(notifications.map(({ params }) => params?.progress)).toEqual(
      notifications.map((_notification, index) => index + 1),
    );
    expect(
      notifications.every(({ params }) => params?.total === undefined),
    ).toBe(true);
  });

  it.each([
    new TypeError("internal type failure"),
    new Error("internal computation failure"),
  ])(
    "preserves an untagged computation failure without calling it invalid input: $name",
    async (cause) => {
      await expect(
        runDerivedOperation(
          context(new AbortController()),
          "compare_artifacts",
          () => {
            throw cause;
          },
        ),
      ).rejects.toBe(cause);
    },
  );

  it.each(["throws", "rejects", "returns", "resolves"] as const)(
    "preserves the tagged integrity failure when the computation %s",
    async (outcome) => {
      const failure = new EvidenceIntegrityError(
        "Source Evidence does not match its digest",
      );
      const result = await runDerivedOperation(
        context(new AbortController()),
        "compare_artifacts",
        () => {
          if (outcome === "throws") throw failure;
          if (outcome === "rejects") return Promise.reject(failure);
          if (outcome === "returns") return err(failure);
          return Promise.resolve(err(failure));
        },
      );
      if (result.ok) throw new Error("Expected an integrity failure");
      expect(result.error).toBe(failure);
    },
  );
});

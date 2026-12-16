import { describe, expect, it, vi } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/index.js";
import {
  javaScriptTransferRetentionBytes,
  measureJavaScriptAnalysisTransfer,
} from "../../../src/javascript/analysis/JavaScriptAnalysisTransfer.js";
import { JavaScriptAnalysisWorker } from "../../../src/javascript/analysis/JavaScriptAnalysisWorker.js";
import { createJavaScriptSourceAnalysis } from "../../../src/javascript/analysis/JavaScriptSourceAnalysis.js";
import { JavaScriptSourceAnalysisCache } from "../../../src/javascript/analysis/JavaScriptSourceAnalysisCache.js";
import { cacheSourceFile } from "../../fixtures/javascriptWorkerSource.js";

describe("JavaScriptSourceAnalysisCache", () => {
  it("skips worker execution on repeated scope checkouts and routes cache hits through worker admission", async () => {
    const scope = new ArtifactResourceScope();
    const fileA = cacheSourceFile(
      "src/first.mjs",
      "export const a = 1;",
      "1".repeat(64),
    );
    const fileB = cacheSourceFile(
      "src/second.mjs",
      "export const b = 2;",
      "2".repeat(64),
    );
    const analyzeSpy = vi.spyOn(JavaScriptAnalysisWorker.prototype, "analyze");
    const admitSpy = vi.spyOn(
      JavaScriptAnalysisWorker.prototype,
      "admitCachedSource",
    );
    try {
      const limits = { heapMb: 256, timeoutMs: 30_000 };
      const capacity = { nodes: 20_000, unknowns: 20_000 };

      const firstPort = await createJavaScriptSourceAnalysis(limits, 2, {
        scope,
      });
      try {
        const resA = await firstPort.analyze(fileA, capacity);
        const resB = await firstPort.analyze(fileB, capacity);
        expect(resA.ok && resB.ok).toBe(true);
      } finally {
        await firstPort.close();
      }
      expect(analyzeSpy).toHaveBeenCalledTimes(2);
      analyzeSpy.mockClear();
      admitSpy.mockClear();

      const fileC = cacheSourceFile(
        "src/third.mjs",
        "export const c = 3;",
        "3".repeat(64),
      );
      const secondPort = await createJavaScriptSourceAnalysis(limits, 2, {
        scope,
      });
      try {
        const hitA = await secondPort.analyze(fileA, capacity);
        const missC = await secondPort.analyze(fileC, capacity);
        expect(hitA.ok && missC.ok).toBe(true);
        expect(admitSpy).toHaveBeenCalledTimes(1);
        expect(analyzeSpy).toHaveBeenCalledTimes(1);
      } finally {
        await secondPort.close();
      }
    } finally {
      analyzeSpy.mockRestore();
      admitSpy.mockRestore();
      await scope.close();
    }
  });

  it("aggregates both worker and cache close failures when closing the scope", async () => {
    const scope = new ArtifactResourceScope();
    const file = cacheSourceFile(
      "src/close-fail.mjs",
      "export const closeFail = 1;",
      "4".repeat(64),
    );
    const port = await createJavaScriptSourceAnalysis(
      { heapMb: 256, timeoutMs: 30_000 },
      1,
      { scope },
    );
    const analyzed = await port.analyze(file, {
      nodes: 20_000,
      unknowns: 20_000,
    });
    expect(analyzed.ok).toBe(true);
    await port.close();

    const workerError = new Error("worker close exploded");
    const cacheError = new Error("cache close exploded");
    const workerCloseSpy = vi
      .spyOn(JavaScriptAnalysisWorker.prototype, "close")
      .mockRejectedValueOnce(workerError);
    const cacheCloseSpy = vi
      .spyOn(JavaScriptSourceAnalysisCache.prototype, "close")
      .mockRejectedValueOnce(cacheError);
    try {
      await expect(scope.close()).rejects.toMatchObject({
        cleanupRejections: expect.arrayContaining([
          expect.objectContaining({ cause: workerError }),
          expect.objectContaining({ cause: cacheError }),
        ]),
      });
    } finally {
      workerCloseSpy.mockRestore();
      cacheCloseSpy.mockRestore();
      await scope.close();
    }
  });

  it("records exact transfer metrics matching measureJavaScriptAnalysisTransfer on worker completion", async () => {
    const scope = new ArtifactResourceScope();
    const file = cacheSourceFile(
      "src/metrics-parity.mjs",
      "export function add(a, b) { return a + b; }",
      "5".repeat(64),
    );
    const setSpy = vi.spyOn(JavaScriptSourceAnalysisCache.prototype, "set");
    try {
      const port = await createJavaScriptSourceAnalysis(
        { heapMb: 256, timeoutMs: 30_000 },
        1,
        { scope },
      );
      const analyzed = await port.analyze(file, {
        nodes: 20_000,
        unknowns: 20_000,
      });
      await port.close();
      expect(analyzed.ok).toBe(true);
      expect(setSpy).toHaveBeenCalledTimes(1);
      const [key, storedResult, metrics] = setSpy.mock.calls[0]!;
      expect(typeof key).toBe("string");
      expect(metrics).toBeDefined();
      const expectedTransfer = measureJavaScriptAnalysisTransfer(
        storedResult.module,
        storedResult.projection,
      );
      expect(metrics!.staticBytes).toBeGreaterThan(0);
      expect({
        moduleBytes: metrics!.moduleBytes,
        moduleRecords: metrics!.moduleRecords,
        graphBytes: metrics!.graphBytes,
        graphRecords: metrics!.graphRecords,
      }).toEqual(expectedTransfer);
      expect(
        javaScriptTransferRetentionBytes(
          metrics!.moduleBytes,
          metrics!.moduleRecords,
        ),
      ).toBe(
        javaScriptTransferRetentionBytes(
          expectedTransfer.moduleBytes,
          expectedTransfer.moduleRecords,
        ),
      );
    } finally {
      setSpy.mockRestore();
      await scope.close();
    }
  });

  it("refunds parent result-budget reservations when trimmed or discarded via settleGraphRetention", async () => {
    const worker = new JavaScriptAnalysisWorker(
      { heapMb: 256, timeoutMs: 30_000 },
      undefined,
      3,
    );
    try {
      const code = [
        "export function f(a, b) {",
        "  const c = a + b;",
        "  return { value: c };",
        "}",
      ].join("\n");
      const file1 = cacheSourceFile("src/trim1.mjs", code, "6".repeat(64));
      const file2 = cacheSourceFile("src/trim2.mjs", code, "7".repeat(64));
      const file3 = cacheSourceFile("src/trim3.mjs", code, "8".repeat(64));
      const liveRes = await worker.analyze(file1, {
        nodes: 20_000,
        unknowns: 20_000,
      });
      expect(liveRes.ok).toBe(true);
      if (!liveRes.ok || liveRes.value.projection === null)
        throw new Error("Expected full live projection");
      const metrics = worker.lastTransferMetrics!;
      expect(metrics.graphBytes).toBeGreaterThan(0);

      // Simulate full application-level discard of file1's graph and partial trim of file2's cached graph.
      worker.settleGraphRetention(null);
      const smallMeta = {
        path: "/tmp/cached-trim.json",
        sha256: "a".repeat(64),
        bytes: 4096,
        staticBytes: metrics.staticBytes,
        moduleBytes: metrics.moduleBytes,
        moduleRecords: metrics.moduleRecords,
        graphBytes: 1_000_000,
        graphRecords: 500,
      };
      const cachedLarge = await worker.admitCachedSource(
        file2,
        "analysis",
        smallMeta,
        async () => liveRes.value,
      );
      expect(cachedLarge?.ok).toBe(true);
      worker.settleGraphRetention({
        roots: [],
        nodesTruncated: true,
        evidenceContexts: [],
        nodes: [],
        relations: [],
        unknowns: [],
        fingerprints: [],
      });

      // After refunding file2's discarded 1_000_000-byte graph reservation, a third large graph is still admitted.
      const thirdAdmitted = await worker.admitCachedSource(
        file3,
        "analysis",
        smallMeta,
        async () => liveRes.value,
      );
      expect(thirdAdmitted?.ok).toBe(true);
    } finally {
      await worker.close();
    }
  });
});

import { analyzeJavaScriptSemantics } from "../../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { projectJavaScriptModuleSemantics } from "../../../src/domain/javascript/javascriptModuleSemanticIr.js";
import {
  createJavaScriptSemanticGraphProjection,
  projectJavaScriptSemanticFileSteps,
  fitJavaScriptSemanticFileProjection,
} from "../../../src/application/javascript/JavaScriptSemanticGraphBuilder.js";
import { completeSteps } from "../../support/completeSteps.js";
import {
  lstat,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import type { JavaScriptArtifactFile } from "../../../src/domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptAnalyzedSource } from "../../../src/domain/javascript/javascriptSourceAnalysis.js";
import { ArtifactResourceScope } from "../../../src/resources/index.js";
import { analyzeJavaScriptStaticSource } from "../../fixtures/javascriptStaticAnalysis.js";
import {
  javaScriptTransferRetentionBytes,
  measureJavaScriptAnalysisTransfer,
} from "../../../src/javascript/analysis/JavaScriptAnalysisTransfer.js";
import { JavaScriptAnalysisWorker } from "../../../src/javascript/analysis/JavaScriptAnalysisWorker.js";
import { createJavaScriptSourceAnalysis } from "../../../src/javascript/analysis/JavaScriptSourceAnalysis.js";
import {
  JavaScriptSourceAnalysisCache,
  javaScriptSourceAnalysisCacheKey,
} from "../../../src/javascript/analysis/JavaScriptSourceAnalysisCache.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
    unlink: vi.fn(actual.unlink),
  };
});

const makeSourceFile = (
  path: string,
  text: string,
  sha256: string,
): JavaScriptArtifactFile => ({
  path,
  container_sha256: "a".repeat(64),
  sha256,
  bytes: Buffer.byteLength(text),
  inventory_artifact_id: `art_${sha256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value: text },
});

const sampleResult = (text: string): JavaScriptAnalyzedSource => ({
  javascript: analyzeJavaScriptStaticSource(text),
  module: null,
  projection: null,
});

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe("JavaScriptSourceAnalysisCache", () => {
  it("changes cache key when any result-affecting input changes", () => {
    const file = makeSourceFile(
      "src/a.js",
      "export const x = 1;",
      "b".repeat(64),
    );
    const base = {
      file,
      capacity: { nodes: 20_000, unknowns: 20_000 },
      limits: {},
      packageType: "module" as const,
      purpose: "analysis" as const,
    };
    const baseKey = javaScriptSourceAnalysisCacheKey(base);
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        file: { ...file, sha256: "c".repeat(64) },
      }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        file: { ...file, path: "src/b.js" },
      }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({ ...base, packageType: "commonjs" }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({ ...base, purpose: "structure-only" }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        capacity: { nodes: 19_999, unknowns: 20_000 },
      }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        limits: { semanticPrecision: { primitive_candidates: 64 } },
      }),
    ).not.toBe(baseKey);
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        limits: {
          memberMutationAllowance: { aliasStates: 8, source: "runtime" },
        },
      }),
    ).not.toBe(baseKey);
    const mjsFile = makeSourceFile(
      "src/a.mjs",
      "export const x = 1;",
      "b".repeat(64),
    );
    expect(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        file: mjsFile,
        packageType: "module",
      }),
    ).toBe(
      javaScriptSourceAnalysisCacheKey({
        ...base,
        file: mjsFile,
        packageType: "unknown",
      }),
    );
  });

  it("evicts tampered entries after SHA-256 verification fails and deletes directory on close", async () => {
    const cache = new JavaScriptSourceAnalysisCache();
    const key = "d".repeat(64);
    const result = sampleResult("export const okValue = 42;");
    await cache.set(key, result);
    const dir = cache.directory;
    expect(dir).toBeDefined();
    expect(await cache.get(key)).toEqual(result);

    const entryPath = join(dir!, `${key}.json`);
    const original = await readFile(entryPath, "utf8");
    await writeFile(entryPath, original.replace("complete", "corrupted"));
    expect(await cache.get(key)).toBeUndefined();
    await expect(lstat(entryPath)).rejects.toMatchObject({ code: "ENOENT" });

    await cache.set(key, result);
    await cache.close();
    expect(cache.directory).toBeUndefined();
    await expect(lstat(dir!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the replacement when an overlapping cache read misses the old file", async () => {
    const fs =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const cache = new JavaScriptSourceAnalysisCache();
    const key = "e".repeat(64);
    const first = sampleResult('fetch("https://first.example");');
    const second = sampleResult('fetch("https://second.example");');
    const readStarted = deferred();
    const oldFileRemoved = deferred();
    const readFailed = deferred<unknown>();
    try {
      await cache.set(key, first);
      const firstMeta = cache.peek(key);
      expect(firstMeta).toBeDefined();
      const entryPath = firstMeta!.path;

      // Use real reads and renames, delaying only their submission to fix the order.
      vi.mocked(readFile).mockImplementationOnce(async (...args) => {
        readStarted.resolve();
        await oldFileRemoved.promise;
        try {
          return await fs.readFile(...args);
        } catch (cause: unknown) {
          readFailed.resolve(cause);
          throw cause;
        }
      });
      vi.mocked(rename).mockImplementationOnce(async (...args) => {
        oldFileRemoved.resolve();
        await expect(readFailed.promise).resolves.toMatchObject({
          code: "ENOENT",
        });
        await fs.rename(...args);
      });

      const staleRead = cache.get(key);
      await readStarted.promise;
      await cache.set(key, second);
      expect(await staleRead).toBeUndefined();
      const replacementMeta = cache.peek(key);
      expect(replacementMeta?.path).toBe(entryPath);
      expect(replacementMeta?.sha256).not.toBe(firstMeta!.sha256);
      await expect(lstat(entryPath)).resolves.toMatchObject({
        size: replacementMeta!.bytes,
      });
      expect(await cache.get(key)).toEqual(second);
    } finally {
      await cache.close();
    }
  });

  it("skips worker execution on repeated scope checkouts and routes cache hits through worker admission", async () => {
    const scope = new ArtifactResourceScope();
    const fileA = makeSourceFile(
      "src/first.mjs",
      "export const a = 1;",
      "1".repeat(64),
    );
    const fileB = makeSourceFile(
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

      const fileC = makeSourceFile(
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

  it.each(["entry", "total"] as const)(
    "checks the %s limit before encoding, accepting the exact UTF-8 size",
    async (boundary) => {
      const entry = sampleResult(
        "export const text = " + JSON.stringify('界"\\\n') + ";",
      );
      const key = "7".repeat(64);
      const bytes = Buffer.byteLength(
        JSON.stringify({ version: 1, key, result: entry }),
      );
      for (const maximum of [bytes - 1, bytes]) {
        const cache = new JavaScriptSourceAnalysisCache({
          maxEntryBytes: boundary === "entry" ? maximum : bytes + 1,
          maxTotalBytes: boundary === "total" ? maximum : bytes + 1,
        });
        const serialize = vi.spyOn(JSON, "stringify");
        try {
          await cache.set(key, entry);
          const wholeRecords = serialize.mock.calls.filter(
            ([value]) => value?.result === entry,
          );
          expect(wholeRecords).toHaveLength(maximum < bytes ? 0 : 1);
          if (maximum < bytes) {
            expect(cache.directory).toBeUndefined();
            expect(cache.peek(key)).toBeUndefined();
          } else {
            expect(cache.peek(key)?.bytes).toBe(bytes);
            expect(await cache.get(key)).toEqual(entry);
          }
        } finally {
          serialize.mockRestore();
          await cache.close();
        }
      }
    },
  );

  it("encodes each record only when its queued write starts", async () => {
    const fs =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const first = sampleResult("export const first = 1;");
    const second = sampleResult("export const second = 2;");
    const started = deferred();
    const release = deferred();
    const cache = new JavaScriptSourceAnalysisCache();
    const serialize = vi.spyOn(JSON, "stringify");
    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return fs.rename(...args);
    });
    const writes: Promise<void>[] = [];
    try {
      writes.push(cache.set("1".repeat(64), first));
      await started.promise;
      writes.push(cache.set("2".repeat(64), second));
      expect(
        serialize.mock.calls.some(([value]) => value?.result === second),
      ).toBe(false);
      release.resolve();
      await Promise.all(writes);
      expect(
        serialize.mock.calls.filter(([value]) => value?.result === second),
      ).toHaveLength(1);
      expect(await cache.get("1".repeat(64))).toEqual(first);
      expect(await cache.get("2".repeat(64))).toEqual(second);
    } finally {
      release.resolve();
      await Promise.allSettled(writes);
      serialize.mockRestore();
      await cache.close();
    }
  });

  it("keeps a failed eviction charged and retries removal before inserting", async () => {
    const entry = sampleResult("export const value = 123;");
    const first = "1".repeat(64);
    const second = "2".repeat(64);
    const maximum = Buffer.byteLength(
      JSON.stringify({ version: 1, key: first, result: entry }),
    );
    const cache = new JavaScriptSourceAnalysisCache({ maxTotalBytes: maximum });
    try {
      await cache.set(first, entry);
      const dir = cache.directory!;
      vi.mocked(unlink).mockRejectedValueOnce(
        Object.assign(new Error("cache entry is busy"), { code: "EBUSY" }),
      );
      await cache.set(second, entry);
      expect(cache.peek(first)?.bytes).toBe(maximum);
      expect(cache.peek(second)).toBeUndefined();
      expect(await readdir(dir)).toEqual([first + ".json"]);

      await cache.set(second, entry);
      expect(cache.peek(first)).toBeUndefined();
      expect(cache.peek(second)?.bytes).toBe(maximum);
      expect(await readdir(dir)).toEqual([second + ".json"]);
    } finally {
      await cache.close();
    }
  });

  it("retries removing a failed temporary write before writing another entry", async () => {
    const entry = sampleResult("export const value = 123;");
    const first = "1".repeat(64);
    const second = "2".repeat(64);
    const maximum = Buffer.byteLength(
      JSON.stringify({ version: 1, key: first, result: entry }),
    );
    const cache = new JavaScriptSourceAnalysisCache({ maxTotalBytes: maximum });
    const busy = Object.assign(new Error("temporary entry is busy"), {
      code: "EBUSY",
    });
    try {
      vi.mocked(rename).mockRejectedValueOnce(busy);
      vi.mocked(unlink).mockRejectedValueOnce(busy);
      await cache.set(first, entry);
      const dir = cache.directory!;
      expect(cache.peek(first)).toBeUndefined();
      expect(await readdir(dir)).toEqual([expect.stringMatching(/\.tmp$/)]);

      vi.mocked(unlink).mockRejectedValueOnce(busy);
      await cache.set(second, entry);
      expect(cache.peek(second)).toBeUndefined();
      expect(await readdir(dir)).toEqual([expect.stringMatching(/\.tmp$/)]);

      await cache.set(second, entry);
      expect(cache.peek(second)?.bytes).toBe(maximum);
      expect(await readdir(dir)).toEqual([second + ".json"]);
    } finally {
      await cache.close();
    }
  });

  it("serializes concurrent set writes within maxTotalBytes and ignores writes after close", async () => {
    const entry = sampleResult("export const value = 123;");
    const payloadBytes = Buffer.byteLength(
      JSON.stringify({ version: 1, key: "0".repeat(64), result: entry }),
      "utf8",
    );
    const cache = new JavaScriptSourceAnalysisCache({
      maxEntryBytes: payloadBytes + 64,
      maxTotalBytes: payloadBytes * 2 + 32,
    });
    const keys = ["1", "2", "3", "4", "5"].map((ch) => ch.repeat(64));
    await Promise.all(keys.map((key) => cache.set(key, entry)));
    const dir = cache.directory!;
    const diskEntries = (await readdir(dir)).filter((name) =>
      name.endsWith(".json"),
    );
    expect(diskEntries.length).toBeLessThanOrEqual(2);
    const retainedCount = keys.filter(
      (key) => cache.peek(key) !== undefined,
    ).length;
    expect(retainedCount).toBeLessThanOrEqual(2);

    await cache.close();
    const serialize = vi.spyOn(JSON, "stringify");
    try {
      await cache.set("6".repeat(64), entry);
      expect(
        serialize.mock.calls.some(([value]) => value?.result === entry),
      ).toBe(false);
    } finally {
      serialize.mockRestore();
    }
    expect(cache.directory).toBeUndefined();
    expect(cache.peek("6".repeat(64))).toBeUndefined();
    await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces pre-decode heap guard and result budgets in admitCachedSource", async () => {
    const worker = new JavaScriptAnalysisWorker(
      { heapMb: 256, timeoutMs: 30_000 },
      undefined,
      2,
    );
    try {
      const file = makeSourceFile(
        "src/huge.mjs",
        "export const h = 1;",
        "9".repeat(64),
      );
      const cachedValue = sampleResult("export const h = 1;");
      const loadSpy = vi.fn(async () => cachedValue);

      const staticHeapRejected = await worker.admitCachedSource(
        file,
        "analysis",
        {
          path: "/tmp/huge.json",
          sha256: "e".repeat(64),
          bytes: 1_000_000_000,
          staticBytes: 1_000_000_000,
          moduleBytes: 0,
          moduleRecords: 0,
          graphBytes: 0,
          graphRecords: 0,
        },
        loadSpy,
      );
      expect(staticHeapRejected?.ok).toBe(false);
      if (staticHeapRejected !== undefined && !staticHeapRejected.ok) {
        expect(staticHeapRejected.error.error).toBeInstanceOf(
          AnalysisResourceConstraintError,
        );
      }
      expect(loadSpy).not.toHaveBeenCalled();

      const fallbackMiss = await worker.admitCachedSource(
        file,
        "analysis",
        {
          path: "/tmp/huge-payload.json",
          sha256: "f".repeat(64),
          bytes: 1_000_000_000,
          staticBytes: 128,
          moduleBytes: 0,
          moduleRecords: 0,
          graphBytes: 0,
          graphRecords: 0,
        },
        loadSpy,
      );
      expect(fallbackMiss).toBeUndefined();
      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  });

  it("aggregates both worker and cache close failures when closing the scope", async () => {
    const scope = new ArtifactResourceScope();
    const file = makeSourceFile(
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
    const file = makeSourceFile(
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
      const file1 = makeSourceFile("src/trim1.mjs", code, "6".repeat(64));
      const file2 = makeSourceFile("src/trim2.mjs", code, "7".repeat(64));
      const file3 = makeSourceFile("src/trim3.mjs", code, "8".repeat(64));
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

it.each([false, true])(
  "caches full per-file facts, never a worker application fit (worker fit: %s)",
  async (workerFit) => {
    const code =
      "export function first(x) { return x + 1; } export function second(x) { return first(x); }";
    const file = makeSourceFile("cache-fit.mjs", code, "b".repeat(64));
    const capacity = { nodes: 100, unknowns: 100 };
    const ir = analyzeJavaScriptSemantics(code);
    const projection = completeSteps(
      projectJavaScriptSemanticFileSteps(file, ir, capacity),
    );
    const record = {
      javascript: analyzeJavaScriptStaticSource(code),
      module: projectJavaScriptModuleSemantics(ir),
      projection,
    };
    let calls = 0;
    const analyze = vi
      .spyOn(JavaScriptAnalysisWorker.prototype, "analyze")
      .mockImplementation(async (...args) => {
        calls += 1;
        const fit = args[6];
        const partial =
          workerFit && calls === 1 && fit !== undefined
            ? fitJavaScriptSemanticFileProjection(projection, fit.capacity)
            : undefined;
        const prepared = fit?.prepare(
          partial?.projection ?? projection,
          partial === undefined
            ? undefined
            : {
                nodes: projection.nodesTruncated,
                unknowns:
                  (projection.omittedUnknownOccurrences?.length ?? 0) > 0,
                applicationNodes: partial.nodesDropped,
                applicationUnknowns: partial.unknownsDropped,
              },
        );
        prepared?.admitted();
        return {
          ok: true,
          value: {
            ...record,
            projection:
              prepared === undefined ? projection : prepared.projection,
          },
        };
      });
    const scope = new ArtifactResourceScope();
    const run = async (nodes: number) => {
      const builder = createJavaScriptSemanticGraphProjection({
        totalNodes: nodes,
        fileNodes: 100,
        totalUnknowns: 100,
        fileUnknowns: 100,
      });
      const port = await createJavaScriptSourceAnalysis(
        { heapMb: 256, timeoutMs: 30000 },
        1,
        { scope },
      );
      try {
        const result = await port.analyze(
          file,
          capacity,
          undefined,
          undefined,
          "module",
          "analysis",
          {
            capacity: builder.remainingFileCapacity(),
            prepare: (value, limits) => {
              const plan = builder.prepareFileProjection(value, limits);
              return {
                projection: plan.retainedProjection,
                admitted: () => plan.adopt(),
              };
            },
          },
        );
        if (!result.ok) throw result.error.error;
        return result.value.projection?.nodes.length ?? 0;
      } finally {
        await port.close();
      }
    };
    try {
      const narrow = await run(3);
      const wide = await run(100);
      expect(wide).toBe(projection.nodes.length);
      expect(wide).toBeGreaterThan(narrow);
      expect(await run(3)).toBe(narrow);
      expect(calls).toBe(workerFit ? 2 : 1);
    } finally {
      analyze.mockRestore();
      await scope.close();
    }
  },
);

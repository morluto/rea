import { createDeferred } from "../../../tests/fixtures/deferred.js";
import { analyzeJavaScriptSemantics } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { projectJavaScriptModuleSemantics } from "../../domain/javascript/javascriptModuleSemanticIr.js";
import {
  createJavaScriptSemanticGraphProjection,
  projectJavaScriptSemanticFileSteps,
  fitJavaScriptSemanticFileProjection,
} from "../../application/javascript/JavaScriptSemanticGraphBuilder.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { cacheSourceFile } from "../../../tests/fixtures/javascriptWorkerSource.js";
import type { JavaScriptAnalyzedSource } from "../../domain/javascript/javascriptSourceAnalysis.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { JavaScriptAnalysisWorker } from "./JavaScriptAnalysisWorker.js";
import { createJavaScriptSourceAnalysis } from "./JavaScriptSourceAnalysis.js";
import {
  JavaScriptSourceAnalysisCache,
  javaScriptSourceAnalysisCacheKey,
} from "./JavaScriptSourceAnalysisCache.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    mkdtemp: vi.fn(actual.mkdtemp),
    rename: vi.fn(actual.rename),
    unlink: vi.fn(actual.unlink),
  };
});

const sampleResult = (text: string): JavaScriptAnalyzedSource => ({
  javascript: analyzeJavaScriptStaticSource(text),
  module: null,
  projection: null,
});

const deferred = <T = void>() => {
  const promise = createDeferred<T>();
  return { promise: promise.promise, resolve: promise.resolve };
};

describe("JavaScriptSourceAnalysisCache", () => {
  it("changes cache key when any result-affecting input changes", () => {
    const file = cacheSourceFile(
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
    const mjsFile = cacheSourceFile(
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

  it("charges replacements once and preserves exact-fit entries on LRU promotion", async () => {
    const entry = sampleResult("export const value = 123;");
    const first = "1".repeat(64);
    const second = "2".repeat(64);
    const third = "3".repeat(64);
    const bytes = Buffer.byteLength(
      JSON.stringify({ version: 1, key: first, result: entry }),
    );
    const cache = new JavaScriptSourceAnalysisCache({
      maxTotalBytes: bytes * 2,
    });
    try {
      await cache.set(first, entry);
      await cache.set(second, entry);
      await cache.set(first, entry);
      expect(await cache.get(second)).toEqual(entry);
      expect(cache.peek(first)?.bytes).toBe(bytes);
      await cache.set(third, entry);
      expect(cache.peek(first)).toBeUndefined();
      expect(cache.peek(second)?.bytes).toBe(bytes);
      expect(cache.peek(third)?.bytes).toBe(bytes);
    } finally {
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
      const file = cacheSourceFile(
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
});

it.each([false, true])(
  "caches full per-file facts, never a worker application fit (worker fit: %s)",
  async (workerFit) => {
    const code =
      "export function first(x) { return x + 1; } export function second(x) { return first(x); }";
    const file = cacheSourceFile("cache-fit.mjs", code, "b".repeat(64));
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

it("retries cache creation after temporary storage becomes available", async () => {
  const cache = new JavaScriptSourceAnalysisCache();
  const result = sampleResult("export const example = 1;");
  const key = "a".repeat(64);
  vi.mocked(mkdtemp).mockRejectedValueOnce(
    new Error("temporary directory unavailable"),
  );
  try {
    await cache.set(key, result);
    expect(cache.directory).toBeUndefined();
    await cache.set(key, result);
    expect(await cache.get(key)).toEqual(result);
  } finally {
    await cache.close();
  }
});

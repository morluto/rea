import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptAnalyzedSource } from "../../domain/javascript/javascriptSourceAnalysis.js";
import { ok } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { JavaScriptAnalysisWorker } from "./JavaScriptAnalysisWorker.js";
import { createJavaScriptSourceAnalysis } from "./JavaScriptSourceAnalysis.js";
import {
  JavaScriptSourceAnalysisCache,
  javaScriptSourceAnalysisCacheKey,
} from "./JavaScriptSourceAnalysisCache.js";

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

  it("skips worker execution on repeated scope checkouts and remaps revokedStaticProjections indices", async () => {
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

      // fileA hits disk cache; fileC misses at caller index 1 (worker index 0), and worker
      // reports a revokedStaticProjection against worker sourceIndex 0 -> must remap to caller index 1.
      const fileC = makeSourceFile(
        "src/third.mjs",
        "export const c = 3;",
        "3".repeat(64),
      );
      const revocationError = new AnalysisResourceConstraintError(
        "analyze_javascript_application",
        "memory",
        "revoked",
        {},
        {},
      );
      analyzeSpy.mockResolvedValueOnce(
        ok({
          ...sampleResult("export const c = 3;"),
          revokedStaticProjections: [
            { sourceIndex: 0, error: revocationError },
          ],
        }),
      );
      const secondPort = await createJavaScriptSourceAnalysis(limits, 2, {
        scope,
      });
      try {
        const hitA = await secondPort.analyze(fileA, capacity);
        const missC = await secondPort.analyze(fileC, capacity);
        expect(hitA.ok).toBe(true);
        expect(analyzeSpy).toHaveBeenCalledTimes(1);
        expect(missC.ok).toBe(true);
        if (missC.ok) {
          expect(missC.value.revokedStaticProjections).toEqual([
            { sourceIndex: 1, error: revocationError },
          ]);
        }
      } finally {
        await secondPort.close();
      }
    } finally {
      analyzeSpy.mockRestore();
      await scope.close();
    }
  });
});

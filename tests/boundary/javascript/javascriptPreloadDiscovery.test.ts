import { beforeEach, expect, it, vi } from "vitest";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import type {
  JavaScriptArtifactFile,
  JavaScriptArtifactFileSet,
} from "../../../src/domain/javascript/javascriptArtifactFiles.js";
import { analyzeParsedJavaScriptStaticSource } from "../../fixtures/javascriptStaticAnalysis.js";
import { parseJavaScriptSource } from "../../../src/domain/javascript/javascriptSourceParser.js";
import { ok, err } from "../../../src/domain/result.js";
import { discoverJavaScriptPreloadPaths } from "../../../src/application/javascript/JavaScriptPreloadDiscovery.js";
import { JavaScriptJsonDocuments } from "../../../src/application/javascript/JavaScriptJsonDocuments.js";
const acquire = vi.fn();
const file = (
  path: string,
  text: string,
  container = "a".repeat(64),
): JavaScriptArtifactFile => ({
  path,
  container_sha256: container,
  sha256: "b".repeat(64),
  bytes: text.length,
  inventory_artifact_id: path,
  kind: path.endsWith("json") ? "package-json" : "javascript",
  unpacked: false,
  text: { included: true, value: text },
});
const declaration =
  'import { BrowserWindow } from "electron"; import { fileURLToPath } from "node:url"; new BrowserWindow({webPreferences:{sandbox:false,preload:fileURLToPath(new URL("./preload.js",import.meta.url))}});';
const fixture = (): JavaScriptArtifactFileSet => ({
  files: [
    file("package.json", '{"type":"module"}'),
    file("preload.js", 'require("./helper.cjs");'),
    file("main.mjs", declaration),
  ],
  unavailable_relevant_files: [],
  containers: [],
  text_bytes_read: 0,
  invalid_utf8_files: 0,
});
const limits = { heapMb: 128, timeoutMs: 5000 };
const close = vi.fn(async () => {});
const analyze = vi.fn(
  async (
    source: JavaScriptArtifactFile,
    _capacity: unknown,
    _signal: AbortSignal | undefined,
    _phase: unknown,
    packageType: "module" | "commonjs" | "unknown" | "unspecified",
  ) => {
    const parsed = parseJavaScriptSource(
      source.text.included ? source.text.value : "",
      source.path,
      packageType,
    )!;
    return ok({
      javascript: analyzeParsedJavaScriptStaticSource(
        source.text.included ? source.text.value : "",
        parsed,
      ),
      module: null,
      projection: null,
    });
  },
);
beforeEach(() => {
  close.mockReset();
  analyze.mockClear();
  acquire.mockReset();
  acquire.mockResolvedValue({ analyze, close });
});
it("resolves an exact preload before its declaring source regardless of inventory order", async () => {
  const result = await discoverJavaScriptPreloadPaths(
    fixture(),
    limits,
    new ArtifactResourceScope(),
    acquire,
  );
  expect(result).toEqual({
    paths: new Set(["a".repeat(64) + ":preload.js"]),
    limitations: [],
  });
  expect(close).toHaveBeenCalledOnce();
  expect(analyze.mock.calls.every((call) => call[2] === undefined)).toBe(true);
});
it("keeps discovering after one source exceeds its worker limit", async () => {
  const files = fixture();
  const limited = vi.fn(
    async (source: JavaScriptArtifactFile, ...rest: unknown[]) =>
      source.path === "big.js"
        ? err({
            error: new AnalysisResourceConstraintError(
              "analyze_javascript_application",
              "memory",
              "big.js exhausted the worker heap",
              { max_heap_mb: 128 },
            ),
            javascript: null,
            module: null,
            projection: null,
          })
        : analyze(source, ...(rest as [unknown, undefined, unknown, "module"])),
  );
  acquire.mockResolvedValue({ analyze: limited, close });
  const result = await discoverJavaScriptPreloadPaths(
    { ...files, files: [file("big.js", ""), ...files.files] },
    limits,
    new ArtifactResourceScope(),
    acquire,
  );
  expect(result).toEqual({
    paths: new Set(["a".repeat(64) + ":preload.js"]),
    limitations: [
      expect.stringMatching(
        /^Preload discovery could not read big\.js \(.*big\.js exhausted the worker heap/u,
      ),
    ],
  });
  expect(limited.mock.calls.map(([source]) => source.path)).toEqual([
    "big.js",
    "preload.js",
    "main.mjs",
  ]);
});
it("does not turn an invalid ESM require declaration into a preload identity", async () => {
  const files = fixture();
  const source = file(
    "main.js",
    'const { BrowserWindow } = require("electron"); new BrowserWindow({webPreferences:{preload:"preload.js"}});',
  );
  expect(
    (
      await discoverJavaScriptPreloadPaths(
        { ...files, files: [...files.files.slice(0, 2), source] },
        limits,
        new ArtifactResourceScope(),
        acquire,
      )
    ).paths,
  ).toEqual(new Set());
});
it("does not transfer preload identity across containers", async () => {
  const files = fixture();
  expect(
    (
      await discoverJavaScriptPreloadPaths(
        {
          ...files,
          files: files.files.map((source) =>
            source.path === "preload.js"
              ? { ...source, container_sha256: "c".repeat(64) }
              : source,
          ),
        },
        limits,
        new ArtifactResourceScope(),
        acquire,
      )
    ).paths,
  ).toEqual(new Set());
});
it("skips discovery when package scope cannot change a .js loader", async () => {
  const files = fixture();
  await discoverJavaScriptPreloadPaths(
    {
      ...files,
      files: [
        file("package.json", '{"type":"commonjs"}'),
        ...files.files.slice(1),
      ],
    },
    limits,
    new ArtifactResourceScope(),
    acquire,
  );
  expect(acquire).not.toHaveBeenCalled();
});
it("stops indexing package manifests before acquiring the worker", async () => {
  const application = fixture();
  const controller = new AbortController();
  const reason = new Error("cancel during package manifest indexing");
  const inspected = new Set<string>();
  let elapsed = 0;
  const now = performance.now.bind(performance);
  const clock = vi
    .spyOn(performance, "now")
    .mockImplementation(() => now() + elapsed);
  const manifests = Array.from({ length: 1_024 }, (_, index) => {
    const manifest = file(`package-${String(index)}/package.json`, "{}");
    return {
      ...manifest,
      get path() {
        if (inspected.size === 0) {
          setImmediate(() => controller.abort(reason));
          elapsed = 16;
        }
        inspected.add(manifest.path);
        return manifest.path;
      },
    };
  });
  try {
    await expect(
      discoverJavaScriptPreloadPaths(
        { ...application, files: [...manifests, ...application.files] },
        limits,
        new ArtifactResourceScope(),
        acquire,
        controller.signal,
      ),
    ).rejects.toMatchObject({ cause: reason });
    expect(inspected.size).toBe(1);
    expect(acquire).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("checks queued cancellation on a matching package before acquiring the worker", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel after the module package matches");
  const read = JavaScriptJsonDocuments.prototype.read;
  const observed = vi
    .spyOn(JavaScriptJsonDocuments.prototype, "read")
    .mockImplementationOnce(function (this: JavaScriptJsonDocuments, file) {
      setImmediate(() => controller.abort(reason));
      return read.call(this, file);
    });
  try {
    await expect(
      discoverJavaScriptPreloadPaths(
        fixture(),
        limits,
        new ArtifactResourceScope(),
        acquire,
        controller.signal,
      ),
    ).rejects.toMatchObject({ cause: reason });
    expect(observed).toHaveBeenCalledTimes(1);
    expect(acquire).not.toHaveBeenCalled();
  } finally {
    observed.mockRestore();
  }
});

it("retains a failed close and the original cancellation until scope cleanup retries", async () => {
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const failure = new AnalysisCancelledError("analyze_javascript_application", {
    cause: reason,
  });
  const failingAnalyze = vi.fn(async () => {
    controller.abort(reason);
    return err({
      error: failure,
      javascript: null,
      module: null,
      projection: null,
    });
  });
  close.mockRejectedValueOnce(new Error("close denied"));
  acquire.mockResolvedValue({ analyze: failingAnalyze, close });
  const scope = new ArtifactResourceScope();
  await expect(
    discoverJavaScriptPreloadPaths(
      fixture(),
      limits,
      scope,
      acquire,
      controller.signal,
    ),
  ).rejects.toMatchObject({
    cleanupIncomplete: true,
    cause: expect.objectContaining({
      errors: expect.arrayContaining([failure]),
    }),
  });
  expect(scope.hasPending).toBe(true);
  expect(failingAnalyze.mock.calls).toHaveLength(1);
  await scope.retryCleanup();
  expect(scope.hasPending).toBe(false);
  expect(close).toHaveBeenCalledTimes(2);
});

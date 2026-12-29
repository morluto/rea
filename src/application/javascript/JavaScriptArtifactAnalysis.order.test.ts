import { expect, it } from "vitest";
import { analyzeAndAdoptJavaScriptArtifactFiles } from "./JavaScriptArtifactAnalysis.js";
import { createJavaScriptSemanticGraphProjection } from "./JavaScriptSemanticGraphBuilder.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { inventorySource as source } from "../../../tests/fixtures/javascriptWorkerSource.js";
import type { JavaScriptSourceAnalysisPort } from "../../domain/javascript/javascriptSourceAnalysis.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import { err, ok } from "../../domain/result.js";

const manifest = (path: string): JavaScriptArtifactFile => ({
  ...source(path),
  kind: "package-json",
  text: { included: true, value: "{}" },
});

const value = {
  javascript: analyzeJavaScriptStaticSource("export const x = 1;"),
  module: null,
  projection: null,
};

const analyze = (
  files: JavaScriptArtifactFile[],
  worker: JavaScriptSourceAnalysisPort["analyze"],
  requested?: string[],
) =>
  analyzeAndAdoptJavaScriptArtifactFiles(
    {
      files,
      unavailable_relevant_files: [],
      containers: [],
      text_bytes_read: files.reduce((sum, file) => sum + file.bytes, 0),
      invalid_utf8_files: 0,
      ...(requested
        ? {
            source_selection: {
              requested_paths: requested,
              unselected_files: 0,
            },
          }
        : {}),
    },
    { analyze: worker },
    createJavaScriptSemanticGraphProjection(),
    async () => {},
  );

const limitedAnalysis = async (
  files: JavaScriptArtifactFile[],
  capacity: number,
  requested?: string[],
) => {
  const analyzed: string[] = [];
  const outcome = await analyze(
    files,
    async (file) => {
      analyzed.push(file.path);
      if (analyzed.length <= capacity) return ok(value);
      return err({
        ...value,
        error: new AnalysisResourceConstraintError(
          "analyze_javascript_application",
          "memory",
          "result capacity exhausted",
          { semantic_result_budget_bytes: 0 },
        ),
      });
    },
    requested,
  );
  expect(outcome.interruption).toBeNull();
  expect(outcome.analysis.files.map(({ file }) => file.path)).toEqual(
    files.map(({ path }) => path),
  );
  const failed = outcome.analysis.files
    .filter(({ analysis_failure }) => analysis_failure !== undefined)
    .map(({ file }) => file.path);
  return { analyzed, failed };
};

it("prioritizes application paths including dependency lookalikes without reordering inventory", async () => {
  const files = [
    source("node_modules/a/index.js"),
    manifest("node_modules/a/package.json"),
    source("node_modules/b/lib/yaml.js"),
    source("out-global-online/main/index.js"),
    source("out-global-online/preload/index.js"),
    manifest("package.json"),
    source("node_modules.js"),
    source("src/node_modules_shim.js"),
  ];
  const dependencies = [
    "node_modules/a/index.js",
    "node_modules/b/lib/yaml.js",
  ];
  expect(await limitedAnalysis(files, 4)).toEqual({
    analyzed: [
      "out-global-online/main/index.js",
      "out-global-online/preload/index.js",
      "node_modules.js",
      "src/node_modules_shim.js",
      ...dependencies,
    ],
    failed: dependencies,
  });
});

it("spends capacity in the requested order for explicitly selected sources", async () => {
  const requested = ["node_modules/selected/index.js", "src/main.js"];
  expect(await limitedAnalysis(requested.map(source), 1, requested)).toEqual({
    analyzed: requested,
    failed: ["src/main.js"],
  });
});

it.each([false, true])(
  "attributes revocation by source despite intervening metadata (cancelled: %s)",
  async (cancelled) => {
    const files = [
      manifest("package.json"),
      source("first.js"),
      source("second.js"),
    ];
    const error = new AnalysisResourceConstraintError(
      "analyze_javascript_application",
      "memory",
      "earlier projection omitted",
      {},
    );
    const cancellation = new AnalysisCancelledError(
      "analyze_javascript_application",
    );
    const outcome = await analyze(files, async (file) => {
      if (file.path === "first.js") return ok(value);
      const revoked = {
        ...value,
        revokedStaticProjections: [{ sourceIndex: 0, error }],
      };
      return cancelled ? err({ ...revoked, error: cancellation }) : ok(revoked);
    });
    const [metadata, first, second] = outcome.analysis.files;
    expect(metadata).not.toHaveProperty("application_projection_failure");
    expect(first).toMatchObject({
      file: { path: "first.js" },
      javascript: { parse_status: "complete" },
      application_projection_failure: {
        reason: expect.stringContaining("earlier projection omitted"),
      },
    });
    expect(second?.file.path).toBe("second.js");
    expect(second).not.toHaveProperty("application_projection_failure");
    expect(outcome.interruption).toBe(cancelled ? cancellation : null);
  },
);

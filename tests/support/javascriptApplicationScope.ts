import { withArtifactResourceScope } from "../fixtures/artifactResourceScope.js";
import {
  analyzeJavaScriptApplication as analyzeOwned,
  type JavaScriptApplicationOptions,
} from "../../src/application/javascript/JavaScriptApplicationService.js";
import { reconstructJavaScriptArtifact as reconstructOwned } from "../../src/application/javascript/JavaScriptArtifactReconstruction.js";
import {
  analyzeJavaScriptApplicationInputSchema,
  javascriptApplicationAnalysisResultSchema,
} from "../../src/domain/javascript/javascriptApplicationAnalysis.js";
import type { ProgressReporter } from "../../src/ports/ProgressReporter.js";
import { javascriptSourceAnalysis } from "../../src/composition/javascriptSourceAnalysis.js";
import { readJavaScriptArtifactFiles as readOwned } from "../../src/artifacts/javascript/JavaScriptArtifactFiles.js";
import type { ArtifactReader } from "../../src/resources/ArtifactReader.js";
import type { ArtifactInventorySnapshot } from "../../src/domain/artifactInventorySnapshot.js";
import { withReusableJavaScriptScopeForTest } from "./reusableJavaScriptScope.js";

export const readJavaScriptArtifactFiles = (
  reader: ArtifactReader,
  snapshot: ArtifactInventorySnapshot,
  signal?: AbortSignal,
  sourcePaths?: readonly string[],
) =>
  withArtifactResourceScope((scope) =>
    readOwned(reader, snapshot, scope, signal, sourcePaths),
  );

export const analyzeJavaScriptApplication = (
  input: unknown,
  options: Omit<JavaScriptApplicationOptions, "sourceAnalysis"> = {},
) =>
  options.signal !== undefined
    ? withArtifactResourceScope((scope) =>
        analyzeOwned(input, scope, {
          sourceAnalysis: javascriptSourceAnalysis,
          ...options,
        }),
      )
    : withReusableJavaScriptScopeForTest((scope) =>
        analyzeOwned(input, scope, {
          sourceAnalysis: javascriptSourceAnalysis,
          ...options,
        }),
      );

export const analyzeJavaScriptFixture = async (
  root: string,
  limits: {
    readonly max_heap_mb?: number;
    readonly analysis_timeout_ms?: number;
    readonly source_paths?: readonly string[];
  } = {},
) => {
  const result = await analyzeJavaScriptApplication({
    input_path: root,
    ...limits,
  });
  if (!result.ok) throw result.error;
  return result.value;
};

export const analyzeJavaScriptFixtureResult = async (
  root: string,
  limits: {
    readonly max_heap_mb?: number;
    readonly analysis_timeout_ms?: number;
    readonly source_paths?: readonly string[];
  } = {},
) =>
  javascriptApplicationAnalysisResultSchema.parse(
    (await analyzeJavaScriptFixture(root, limits)).normalized_result,
  );

export const reconstructJavaScriptArtifact = (
  rawInput: unknown,
  signal?: AbortSignal,
  progress?: ProgressReporter,
) =>
  signal !== undefined
    ? withArtifactResourceScope((scope) =>
        reconstructOwned(
          analyzeJavaScriptApplicationInputSchema.parse(rawInput),
          scope,
          javascriptSourceAnalysis,
          signal,
          progress,
        ),
      )
    : withReusableJavaScriptScopeForTest((scope) =>
        reconstructOwned(
          analyzeJavaScriptApplicationInputSchema.parse(rawInput),
          scope,
          javascriptSourceAnalysis,
          signal,
          progress,
        ),
      );

export const reconstructJavaScriptFixture = (inputPath: string) =>
  reconstructJavaScriptArtifact({ input_path: inputPath });

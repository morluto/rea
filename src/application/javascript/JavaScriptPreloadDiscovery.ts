import { posix } from "node:path";

import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../../domain/analysisErrorCleanup.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { translateArtifactOperationFailure } from "../../resources/index.js";
import type { JavaScriptArtifactFileSet } from "../../domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptSourceAnalysisLimits } from "../../domain/javascript/javascriptSourceAnalysis.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import type { JavaScriptSourceAnalysisFactory } from "../../ports/javascript/JavaScriptSourceAnalysisFactory.js";
import {
  assertJavaScriptAnalysisActive,
  checkpointJavaScriptAnalysis,
  completeJavaScriptAnalysisSteps,
} from "./JavaScriptAnalysisControl.js";
import {
  createJavaScriptPackageTypeLookupSteps,
  type JavaScriptPackageTypeLookup,
} from "./JavaScriptArtifactAnalysis.js";
import { JavaScriptJsonDocuments } from "./JavaScriptJsonDocuments.js";
import { resolveArtifactPathByContext } from "./JavaScriptArtifactPathResolution.js";

export interface JavaScriptPreloadDiscovery {
  readonly paths: ReadonlySet<string>;
  readonly limitations: readonly string[];
}

function* requiresPreloadDiscovery(
  fileSet: JavaScriptArtifactFileSet,
  packageTypeFor: JavaScriptPackageTypeLookup,
): Generator<void, boolean, void> {
  for (const file of fileSet.files) {
    if (
      file.kind === "javascript" &&
      file.text.included &&
      posix.extname(file.path) === ".js" &&
      packageTypeFor(file) === "module"
    )
      return true;
    yield;
  }
  return false;
}

async function preparePreloadDiscovery(
  fileSet: JavaScriptArtifactFileSet,
  jsonDocuments: JavaScriptJsonDocuments,
  signal?: AbortSignal,
) {
  const packageTypeFor = await completeJavaScriptAnalysisSteps(
    createJavaScriptPackageTypeLookupSteps(fileSet, jsonDocuments),
    signal,
  );
  const required = await completeJavaScriptAnalysisSteps(
    requiresPreloadDiscovery(fileSet, packageTypeFor),
    signal,
  );
  if (!required) return null;
  const sources = fileSet.files.filter(
    (file) => file.kind === "javascript" && file.text.included,
  );
  const files = new Map(fileSet.files.map((file) => [file.path, file]));
  return { packageTypeFor, sources, files };
}

export const discoverJavaScriptPreloadPaths = async (
  fileSet: JavaScriptArtifactFileSet,
  limits: JavaScriptSourceAnalysisLimits,
  scope: ArtifactResourceScope,
  sourceAnalysis: JavaScriptSourceAnalysisFactory,
  signal?: AbortSignal,
): Promise<JavaScriptPreloadDiscovery> => {
  const paths = new Set<string>();
  const limitations: string[] = [];
  const jsonDocuments = new JavaScriptJsonDocuments();
  const prepared = await preparePreloadDiscovery(
    fileSet,
    jsonDocuments,
    signal,
  );
  await checkpointJavaScriptAnalysis(signal);
  if (prepared === null) return { paths, limitations };
  const { packageTypeFor, sources, files } = prepared;
  const worker = await sourceAnalysis(limits, sources.length, {
    scope,
  });
  let outcome: { kind: "completed" } | { kind: "failed"; cause: unknown } = {
    kind: "completed",
  };
  try {
    for (const [index, file] of sources.entries()) {
      const result = await worker.analyze(
        file,
        { nodes: 0, unknowns: 0 },
        signal,
        undefined,
        packageTypeFor(file),
        "preload-discovery",
      );
      if (!result.ok) {
        const { error } = result.error;
        if (signal?.aborted === true || error instanceof AnalysisCancelledError)
          throw error;
        const skipped =
          error instanceof AnalysisResourceConstraintError &&
          error.reportedLimits?.parent_result_budget_exhausted !== true;
        const later = sources.length - index - 1;
        limitations.push(
          skipped || later === 0
            ? `Preload discovery could not read ${file.path} (${error.message}); a .js preload declared only there keeps its package scope.`
            : `Preload discovery stopped at ${file.path} (${error.message}); a .js preload declared only there or in ${String(later)} later sources keeps its package scope.`,
        );
        if (skipped) continue;
        break;
      }
      for (const window of result.value.javascript.electron.browser_windows) {
        if (
          window.preload_path === null ||
          window.loader_authority === "candidate"
        )
          continue;
        const resolution = resolveArtifactPathByContext({
          declaredPath: window.preload_path,
          sourcePath: file.path,
          context: window.preload_resolution_context,
          files,
          jsonDocuments,
          unanalyzedFiles: fileSet.unanalyzed_files,
          runtimePathKind: "exact-file",
        });
        if (
          resolution.resolution_status !== "resolved" ||
          resolution.resolved_path === null
        )
          continue;
        const target = files.get(resolution.resolved_path);
        if (target?.container_sha256 === file.container_sha256)
          paths.add(`${target.container_sha256}:${target.path}`);
      }
    }
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
    throw cause;
  } finally {
    const cleanup = await scope.release({
      kind: "javascript-source-analysis",
      analysis: worker,
      resource: "JavaScript preload discovery",
    });
    if (cleanup.kind === "failed") {
      if (outcome.kind === "failed" && outcome.cause instanceof AnalysisError)
        throw analysisErrorWithCleanupFailure(
          outcome.cause,
          translateArtifactOperationFailure(
            "analyze_javascript_application",
            scope.cleanupFailure({ kind: "completed" }, [cleanup]),
          ),
          "analyze_javascript_application",
        );
      throw scope.cleanupFailure(outcome, [cleanup]);
    }
  }
  assertJavaScriptAnalysisActive(signal);
  return { paths, limitations };
};

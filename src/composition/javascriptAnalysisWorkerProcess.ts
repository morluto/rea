import type { JavaScriptSemanticFileProjection } from "../domain/javascript/javascriptSemanticFileProjection.js";
import { moduleResolutionModeForJavaScriptReference } from "../domain/javascript/javascriptModuleResolutionMode.js";
import { parseJavaScriptSource } from "../domain/javascript/javascriptSourceParser.js";
import {
  analyzeParsedJavaScriptStaticSourceSteps,
  memberMutationRefusedJavaScriptStaticAnalysisSteps,
} from "../domain/javascript/javascriptStaticAnalysis.js";
import type { JavaScriptStaticAnalysis } from "../domain/javascript/javascriptStaticAnalysisTypes.js";
import { isJavaScriptMemberMutationRefusal } from "../domain/javascript/javascriptSemanticWorkAllowance.js";
import {
  analyzeParsedJavaScriptSemanticsSteps,
  indexJavaScriptBindingsWithReceiversSteps,
  type JavaScriptReceiverIndex,
} from "../domain/javascript/javascriptSemanticAnalysis.js";
import { failedJavaScriptStaticAnalysis } from "../domain/javascript/javascriptStaticAnalysisHelpers.js";
import { projectJavaScriptModuleSemantics } from "../domain/javascript/javascriptModuleSemanticIr.js";
import {
  javaScriptTransferByteBudget,
  measureJavaScriptModuleTransfer,
  measureJavaScriptAnalysisTransfer,
  javaScriptTransferRetentionBytes,
} from "../javascript/analysis/JavaScriptAnalysisTransfer.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import {
  projectJavaScriptSemanticFileSteps,
  fitJavaScriptSemanticFileProjection,
} from "../application/javascript/JavaScriptSemanticGraphBuilder.js";
import { runAnalysisSteps } from "../application/javascript/JavaScriptAnalysisScheduler.js";
import {
  serveJavaScriptAnalysisWorker,
  type JavaScriptSourceWorkerAnalyzer,
} from "../javascript/analysis/JavaScriptAnalysisWorkerServer.js";
import { errorMessage } from "../kernel/errorMessage.js";

const STATIC_PHASE_RESOLUTION_MODE = "import";

const analyze: JavaScriptSourceWorkerAnalyzer = async (
  file,
  capacity,
  callbacks,
  packageType,
  purpose,
  precision,
  memberMutationAllowance,
) => {
  if (!file.text.included)
    throw new TypeError("JavaScript worker requires decoded source text");
  await callbacks.phase("parse");
  let parsed = parseJavaScriptSource(file.text.value, file.path, packageType);
  if (parsed === null) {
    await callbacks.checkpoint(failedJavaScriptStaticAnalysis());
    return null;
  }
  await callbacks.phase("static");
  const static_ = await staticCheckpoint(
    file.text.value,
    parsed,
    callbacks,
    purpose,
    precision,
    memberMutationAllowance,
  );
  if (static_ === null || purpose === "structure-only") return null;
  const { resultBudgetBytes, callPaths, lexicalIndex } = static_;
  if (resultBudgetBytes === 0)
    throw new AnalysisResourceConstraintError(
      "analyze_javascript_application",
      "memory",
      `The parent reserved its remaining result capacity for static observations; semantic analysis of ${file.path} was not started`,
      { semantic_result_budget_bytes: 0 },
      { measuredExhaustion: true },
    );
  await callbacks.phase("semantic");
  const resolutionMode = moduleResolutionModeForJavaScriptReference(
    file.path,
    "static-import",
  );
  const ir = await runAnalysisSteps(
    analyzeParsedJavaScriptSemanticsSteps(
      parsed,
      resolutionMode,
      capacity.nodes,
      precision,
      memberMutationAllowance,
      resolutionMode === STATIC_PHASE_RESOLUTION_MODE
        ? lexicalIndex
        : undefined,
    ),
  );
  parsed = null;
  const module = projectJavaScriptModuleSemantics(ir);
  const measured = measureJavaScriptModuleTransfer(
    module,
    javaScriptTransferByteBudget(resultBudgetBytes),
  );
  if (measured.retentionBytes > resultBudgetBytes)
    throw new AnalysisResourceConstraintError(
      "analyze_javascript_application",
      "memory",
      `Completed module facts for ${file.path} exceed the parent's offered result budget; static facts were retained`,
      {
        semantic_result_budget_bytes: resultBudgetBytes,
        module_transfer_bytes: measured.bytes,
      },
      { measuredExhaustion: true },
    );
  await callbacks.phase("projection");
  const projection: JavaScriptSemanticFileProjection = await runAnalysisSteps(
    projectJavaScriptSemanticFileSteps(file, ir, capacity, callPaths),
  );
  const fit = callbacks.projectionFit?.();
  if (fit !== undefined) {
    const transfer = measureJavaScriptAnalysisTransfer(module, projection);
    const retained =
      javaScriptTransferRetentionBytes(
        transfer.moduleBytes,
        transfer.moduleRecords,
      ) +
      javaScriptTransferRetentionBytes(
        transfer.graphBytes,
        transfer.graphRecords,
      );
    if (
      retained > resultBudgetBytes &&
      transfer.moduleBytes + transfer.graphBytes > fit.maximumTransferBytes
    ) {
      const sourceNodes = projection.nodesTruncated;
      const sourceUnknowns =
        (projection.omittedUnknownOccurrences?.length ?? 0) > 0;
      const fitted = fitJavaScriptSemanticFileProjection(
        projection,
        fit.capacity,
      );
      return {
        module,
        projection: fitted.projection,
        sourceProjectionLimits: {
          nodes: sourceNodes,
          unknowns: sourceUnknowns,
          applicationNodes: fitted.nodesDropped,
          applicationUnknowns: fitted.unknownsDropped,
        },
      };
    }
  }
  return { module, projection };
};

const staticCheckpoint = async (
  source: string,
  parsed: NonNullable<ReturnType<typeof parseJavaScriptSource>>,
  callbacks: Parameters<JavaScriptSourceWorkerAnalyzer>[2],
  purpose: Parameters<JavaScriptSourceWorkerAnalyzer>[4],
  precision: Parameters<JavaScriptSourceWorkerAnalyzer>[5],
  memberMutationAllowance: Parameters<JavaScriptSourceWorkerAnalyzer>[6],
): Promise<{
  readonly resultBudgetBytes: number;
  readonly callPaths: JavaScriptStaticAnalysis["electron"]["call_paths"];
  readonly lexicalIndex?: JavaScriptReceiverIndex;
} | null> => {
  const reused =
    purpose === "preload-discovery" ? undefined : callbacks.reusedStatic();
  if (reused !== undefined) {
    const resultBudgetBytes = await callbacks.checkpointReused(reused);
    return reused.parse_status === "failed"
      ? null
      : { resultBudgetBytes, callPaths: reused.call_paths };
  }
  let facts: JavaScriptStaticAnalysis;
  let lexicalIndex: JavaScriptReceiverIndex | undefined;
  try {
    lexicalIndex = await runAnalysisSteps(
      indexJavaScriptBindingsWithReceiversSteps(
        parsed.program,
        undefined,
        precision,
        memberMutationAllowance,
      ),
    );
    facts = await runAnalysisSteps(
      analyzeParsedJavaScriptStaticSourceSteps(
        source,
        parsed,
        precision,
        memberMutationAllowance,
        lexicalIndex,
      ),
    );
  } catch (cause: unknown) {
    if (
      purpose !== "preload-discovery" &&
      isJavaScriptMemberMutationRefusal(cause)
    )
      await callbacks.checkpoint(
        await runAnalysisSteps(
          memberMutationRefusedJavaScriptStaticAnalysisSteps(
            source,
            parsed,
            cause,
            lexicalIndex,
          ),
        ),
      );
    throw cause;
  }
  if (purpose === "preload-discovery") {
    callbacks.retainStatic(facts);
    const empty = failedJavaScriptStaticAnalysis();
    await callbacks.checkpoint({
      ...empty,
      parse_status: facts.parse_status,
      parse_error_count: facts.parse_error_count,
      analysis_coverage: facts.analysis_coverage,
      visited_ast_nodes: facts.visited_ast_nodes,
      limitations: facts.limitations,
      electron: {
        ...empty.electron,
        browser_windows: facts.electron.browser_windows,
      },
    });
    return null;
  }
  const resultBudgetBytes = await callbacks.checkpoint(facts);
  return facts.parse_status === "failed"
    ? null
    : {
        resultBudgetBytes,
        callPaths: facts.electron.call_paths,
        lexicalIndex,
      };
};

try {
  await serveJavaScriptAnalysisWorker(analyze);
} catch (cause: unknown) {
  process.stderr.write(`${errorMessage(cause)}\n`);
  process.exitCode = 1;
}

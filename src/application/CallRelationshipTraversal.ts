import type { CallRelationshipDirection } from "../contracts/enhancedInputs.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { parseRelatedAddresses } from "../domain/native/nativeObservation.js";
import type { Result } from "../domain/result.js";

export const CALL_RELATIONSHIP_TRAVERSALS = {
  forward: { operation: "procedure_callees", relation: "callees" },
  backward: { operation: "procedure_callers", relation: "callers" },
} as const satisfies Readonly<
  Record<
    CallRelationshipDirection,
    {
      readonly operation: AnalysisOperation;
      readonly relation: "callees" | "callers";
    }
  >
>;

export type CallRelationshipObserver = (
  name: AnalysisOperation,
  arguments_: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
  selectorOrigin?: ExecutionOptions["selectorOrigin"],
) => Promise<Result<AnalysisExecution, AnalysisError>>;

export type CallRelationshipRead =
  | {
      readonly status: "observed";
      readonly execution: AnalysisExecution;
      readonly related: readonly string[];
    }
  | { readonly status: "unavailable"; readonly error: AnalysisError }
  | { readonly status: "unreadable"; readonly error: AnalysisOutputError }
  | { readonly status: "stopped"; readonly error: AnalysisError };

export const stopsTraversal = (error: AnalysisError): boolean =>
  error._tag === "AnalysisCancelledError" || error.cleanupIncomplete;

export const readCallRelationships = async (
  observe: CallRelationshipObserver,
  direction: CallRelationshipDirection,
  procedure: string,
  signal?: AbortSignal,
): Promise<CallRelationshipRead> => {
  const { operation, relation } = CALL_RELATIONSHIP_TRAVERSALS[direction];
  const execution = await observe(operation, { procedure }, signal, "provider");
  if (!execution.ok)
    return {
      status: stopsTraversal(execution.error) ? "stopped" : "unavailable",
      error: execution.error,
    };
  const related = parseRelatedAddresses(
    execution.value.result,
    relation,
    operation,
  );
  return related.ok
    ? { status: "observed", execution: execution.value, related: related.value }
    : { status: "unreadable", error: related.error };
};

export const cleanupStoppedTraversal = (
  procedure: string,
  unexpanded: number,
): string =>
  `Traversal stopped at ${procedure} because the provider did not confirm cleanup of resources it owns; ${unexpanded === 1 ? "1 discovered procedure was" : `${unexpanded} discovered procedures were`} not expanded.`;

import type { ToolAvailabilityDeclaration } from "../contracts/toolAvailability.js";
import { TOOL_CONTRACTS } from "../contracts/toolContracts.js";
import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  admitTool,
  type SessionLane,
  type SessionRefusal,
} from "../application/binary/sessionAdmission.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { currentMcpToolRequest } from "./McpToolRequest.js";

export type WithAdmittedAnalysis = <Value>(
  operationName: string,
  signal: AbortSignal | undefined,
  operation: (analysis: AnalysisOperationPort) => Promise<Value>,
) => Promise<Result<Value, AnalysisError>>;

export type ServerAnalysisSource =
  | { readonly kind: "session"; readonly session: BinarySessionPort }
  | { readonly kind: "fixed"; readonly analysis: AnalysisOperationPort };

export type ToolAdmission = (tool: string) => SessionRefusal | undefined;

const DECLARED_AVAILABILITY: ReadonlyMap<
  string,
  ToolAvailabilityDeclaration | undefined
> = new Map(
  TOOL_CONTRACTS.map((contract) => [
    contract.name,
    "availability" in contract ? contract.availability : undefined,
  ]),
);

const admitDeclaredTool = (
  tool: string,
  lane: SessionLane,
): SessionRefusal | undefined =>
  admitTool(tool, DECLARED_AVAILABILITY.get(tool), lane);

export const toolAdmission = (
  source: ServerAnalysisSource,
  noTargetRecovery?: string,
): ToolAdmission | undefined =>
  source.kind === "session"
    ? (tool) => {
        const refusal = admitDeclaredTool(tool, source.session.sessionLane());
        return refusal?.blocking === "no_target" &&
          noTargetRecovery !== undefined
          ? { ...refusal, remediation: noTargetRecovery }
          : refusal;
      }
    : undefined;

const runAdmission = (source: ServerAnalysisSource): WithAdmittedAnalysis =>
  source.kind === "session"
    ? (operationName, signal, operation) =>
        currentMcpToolRequest()?.admit(
          source.session,
          operationName,
          signal,
          operation,
        ) ??
        source.session.withAdmittedAnalysis(operationName, signal, operation)
    : async (operationName, signal, operation) =>
        isAborted(signal)
          ? err(cancelledBy(operationName, signal))
          : ok(await operation(source.analysis));

export const withAdmittedAnalysis = (
  source: ServerAnalysisSource,
): WithAdmittedAnalysis => {
  const run = runAdmission(source);
  return async (operationName, signal, operation) => {
    try {
      return await run(operationName, signal, operation);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err(cause);
      throw cause;
    }
  };
};

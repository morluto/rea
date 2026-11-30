import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  admitTool,
  type SessionRefusal,
} from "../application/binary/sessionAdmission.js";
import { TOOL_CONTRACTS } from "../contracts/toolContracts.js";
import type { ToolAvailabilityDeclaration } from "../contracts/toolAvailability.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { currentMcpToolRequest } from "./McpToolRequest.js";

/** Run a provider-backed tool while its target binding stays admitted. */
export type WithAdmittedAnalysis = <Value>(
  operationName: string,
  signal: AbortSignal | undefined,
  operation: (analysis: AnalysisOperationPort) => Promise<Value>,
) => Promise<Result<Value, AnalysisError>>;

/** Select exactly one owner for a server's analysis operation binding. */
export type ServerAnalysisSource =
  | { readonly kind: "session"; readonly session: BinarySessionPort }
  | { readonly kind: "fixed"; readonly analysis: AnalysisOperationPort };

/** The session's current refusal of a named tool, if it would refuse it. */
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

/**
 * Read session admission for a named tool from the source's owner. A fixed
 * analysis has no session state to refuse on.
 */
export const toolAdmission = (
  source: ServerAnalysisSource,
): ToolAdmission | undefined =>
  source.kind === "session"
    ? (tool) =>
        admitTool(
          tool,
          DECLARED_AVAILABILITY.get(tool),
          source.session.sessionLane(),
        )
    : undefined;

/** Run against the source's explicit owner, admitting session-scoped work. */
export const withAdmittedAnalysis = (
  source: ServerAnalysisSource,
): WithAdmittedAnalysis =>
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
        signal?.aborted === true
          ? err(cancelledBy(operationName, signal))
          : ok(await operation(source.analysis));

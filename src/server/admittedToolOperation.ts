import type {
  ServerContext,
  CallToolResult,
} from "@modelcontextprotocol/server";

import { toolReturnsTargetContent } from "../contracts/toolEffects.js";
import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";

export const runAdmittedToolOperation = async (
  server: Pick<EvidenceMcpServer, "delivery">,
  admission: WithAdmittedAnalysis | undefined,
  operationName: string,
  signal: ServerContext["mcpReq"]["signal"],
  operation: (analysis?: AnalysisOperationPort) => Promise<CallToolResult>,
): Promise<CallToolResult> => {
  if (admission === undefined) return operation();
  const admitted = await admission(operationName, signal, operation);
  return admitted.ok
    ? admitted.value
    : server.delivery.toErrorToolResult(
        admitted.error,
        toolReturnsTargetContent(operationName),
      );
};

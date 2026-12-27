import {
  fromJsonSchema,
  type CallToolResult,
} from "@modelcontextprotocol/server";

import type { ReplayArguments } from "../../application/environment/environmentReplay.js";
import type { EnvironmentToolAnswer } from "../../application/environment/environmentToolAnswer.js";
import {
  advertisedEnvironmentTool,
  REPLAY_CATALOG_INSTRUCTIONS,
  type EnvironmentToolDefinition,
} from "../../application/environment/environmentTools.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  bufferedJsonParts,
  jsonParts,
} from "../../domain/jsonSerialization.js";
import { err } from "../../domain/result.js";
import { PRODUCT_IDENTITY } from "../../identity.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { RequestTrackingMcpServer } from "../RequestTrackingMcpServer.js";
import {
  advertisedSchema,
  standardInputIssue,
} from "../toolRegistrationSchema.js";
import {
  TARGET_CONTENT_RESULT_META,
  UNTRUSTED_CONTENT_INSTRUCTIONS,
} from "../toolResultEncoding.js";

const replayToolFailure = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
  _meta: TARGET_CONTENT_RESULT_META,
});

const encodeReplayText = async (
  value: unknown,
  signal: AbortSignal,
): Promise<string> => {
  signal.throwIfAborted();
  const parts: string[] = [];
  for (const part of bufferedJsonParts(jsonParts(value))) {
    if (parts.length > 0) {
      await dispatchQueuedInterrupts();
      signal.throwIfAborted();
    }
    parts.push(part);
  }
  return parts.join("");
};

export const createEnvironmentMcpServer = (
  name: string,
  tools: readonly EnvironmentToolDefinition[],
  answer: EnvironmentToolAnswer,
): RequestTrackingMcpServer => {
  const server = new RequestTrackingMcpServer(
    { name, version: PRODUCT_IDENTITY.packageVersion },
    {
      instructions: `${UNTRUSTED_CONTENT_INSTRUCTIONS} ${REPLAY_CATALOG_INSTRUCTIONS}`,
    },
  );
  for (const definition of tools) {
    const advertised = advertisedEnvironmentTool(definition);
    const schema = fromJsonSchema<ReplayArguments>(definition.inputSchema)[
      "~standard"
    ];
    server.registerTool(
      definition.name,
      {
        description: advertised.description,
        inputSchema: advertisedSchema({
          input: () => advertised.inputSchema,
          output: () => advertised.inputSchema,
        }),
        annotations: definition.annotations,
      },
      async (input, { mcpReq }): Promise<CallToolResult> => {
        try {
          const checked = await schema.validate(input);
          mcpReq.signal.throwIfAborted();
          const replayed =
            checked.issues === undefined
              ? answer(definition.tool, checked.value)
              : err(
                  new AnalysisInputError(
                    definition.name,
                    {
                      userMessage: `The arguments for environment tool ${definition.name} do not match its input contract.`,
                      remediationAction: `Call tools/list on this environment. Check the input schema for ${definition.name} and correct the arguments before retrying.`,
                    },
                    [standardInputIssue(checked.issues)],
                  ),
                );
          if (!replayed.ok)
            return replayToolFailure(
              await encodeReplayText(
                projectAnalysisError(replayed.error),
                mcpReq.signal,
              ),
            );
          return {
            content: [
              {
                type: "text",
                text: await encodeReplayText(replayed.value, mcpReq.signal),
              },
            ],
            structuredContent: replayed.value,
            _meta: TARGET_CONTENT_RESULT_META,
          };
        } catch (cause) {
          mcpReq.signal.throwIfAborted();
          return replayToolFailure(errorMessage(cause));
        }
      },
    );
  }
  return server;
};

import { promptArgumentsSchema } from "./promptArguments.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import { currentMcpRequestSignal } from "./ErrorEvidenceTransport.js";
import type { RegisteredPrompt } from "@modelcontextprotocol/server";

import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  guidedPromptArgumentValues,
  renderGuidedPrompt,
  type PromptContract,
} from "../contracts/promptContracts.js";
import { promptsForToolFamilies } from "../contracts/promptToolFamilyScope.js";
import {
  createPromptCompletionSource,
  type PromptCompletionSource,
} from "./promptCompletion.js";

export interface GuidedPromptRegistry {
  update(contract: PromptContract): void;
}

export const registerGuidedPrompts = (
  server: EvidenceMcpServer,
  analysis: AnalysisOperationPort,
  session?: BinarySessionPort,
): GuidedPromptRegistry => {
  const source = createPromptCompletionSource(analysis, session);
  const completion = server.bindPromptCompletion({
    async complete(kind, value, context) {
      return server.runRequest(currentMcpRequestSignal(), () =>
        source.complete(kind, value, context),
      );
    },
  });
  const prompts = new Map<string, RegisteredPrompt>();
  for (const contract of promptsForToolFamilies(server.advertisedToolFamilies))
    prompts.set(contract.name, registerPrompt(server, contract, completion));
  return {
    update(contract) {
      const prompt = prompts.get(contract.name);
      const scoped = promptsForToolFamilies(server.advertisedToolFamilies, [
        contract,
      ])[0];
      if (prompt === undefined || scoped === undefined)
        throw new RangeError(`Unknown guided prompt ${contract.name}`);
      const argsSchema = promptArgumentsSchema(scoped, completion);
      prompt.update({
        title: scoped.title,
        description: scoped.description,
        argsSchema,
        callback: (arguments_) => promptResult(scoped, arguments_),
      });
    },
  };
};

const registerPrompt = (
  server: EvidenceMcpServer,
  contract: PromptContract,
  completion: PromptCompletionSource,
): RegisteredPrompt => {
  const argsSchema = promptArgumentsSchema(contract, completion);
  return server.registerCanonicalPrompt(
    contract.name,
    {
      title: contract.title,
      description: contract.description,
      argsSchema,
    },
    (arguments_) => promptResult(contract, arguments_),
  );
};

const promptResult = (contract: PromptContract, arguments_: unknown) => {
  const values = guidedPromptArgumentValues(contract, arguments_);
  return {
    description: contract.description,
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: renderGuidedPrompt(contract, values),
        },
      },
    ],
  };
};

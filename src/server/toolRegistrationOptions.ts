import {
  REA_MCP_META_KEY,
  type ToolContract,
  type ToolFamilyMeta,
} from "../contracts/toolContractTypes.js";
import { toolFamilyId } from "../contracts/toolFamilies.js";
import { describeToolPrerequisite } from "../contracts/toolAvailability.js";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { z } from "zod";
import {
  getEvidenceInputContract,
  type EvidenceRequestFrameInput,
} from "../domain/evidenceInputContract.js";
import {
  toolInputSchemaWithMetadata,
  toolOutputSchemaWithMetadata,
} from "../contracts/toolSchemaMetadata.js";
import {
  canReferenceInlineEvidence,
  markEvidenceInput,
} from "./evidenceInputRegistration.js";

export const toolRegistrationOptions = <Contract extends ToolContract>(
  contract: Contract,
): {
  readonly title: Contract["title"];
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<
    z.input<Contract["inputSchema"]>,
    EvidenceRequestFrameInput<z.output<Contract["inputSchema"]>>
  >;
  readonly outputSchema: Contract["outputSchema"];
  readonly annotations: Contract["annotations"];
  readonly _meta?: ToolFamilyMeta;
} => {
  const family = toolFamilyId(contract.name);
  const advertised = toolInputSchemaWithMetadata(contract);
  const evidenceInputs = getEvidenceInputContract<Contract["inputSchema"]>(
    contract.inputSchema,
  );
  const inputSchema = {
    "~standard": {
      version: advertised["~standard"].version,
      vendor: advertised["~standard"].vendor,
      jsonSchema: advertised["~standard"].jsonSchema,
      validate: evidenceInputs.frameSchema["~standard"].validate,
    },
  };
  return {
    title: contract.title,
    description: describeToolPrerequisite(
      contract.description,
      contract.availability,
    ),
    inputSchema: evidenceInputs.hasEvidenceReferenceAlternative
      ? markEvidenceInput(inputSchema)
      : inputSchema,
    outputSchema: toolOutputSchemaWithMetadata(contract),
    annotations: contract.annotations,
    ...(family === undefined
      ? {}
      : { _meta: { [REA_MCP_META_KEY]: { family } } }),
  };
};

export const applicationToolRegistrationOptions = <
  Contract extends ToolContract,
>(
  contract: Contract,
) => {
  const registration = toolRegistrationOptions(contract);
  const inputSchema: StandardSchemaWithJSON = {
    "~standard": {
      ...registration.inputSchema["~standard"],
      vendor: "rea-application",
      validate: (value: unknown) => ({ value }),
    },
  };
  return {
    ...registration,
    inputSchema: canReferenceInlineEvidence(registration.inputSchema)
      ? markEvidenceInput(inputSchema)
      : inputSchema,
  };
};

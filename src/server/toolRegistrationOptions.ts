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
import { registerToolInput } from "./evidenceInputRegistration.js";

const registrationOptions = <
  Contract extends ToolContract,
  Input = unknown,
  Output = Input,
>(
  contract: Contract,
  validate: StandardSchemaWithJSON<Input, Output>["~standard"]["validate"],
  vendor?: string,
): {
  readonly title: Contract["title"];
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<Input, Output>;
  readonly outputSchema: Contract["outputSchema"];
  readonly annotations: Contract["annotations"];
  readonly _meta?: ToolFamilyMeta;
} => {
  const family = toolFamilyId(contract.name);
  const advertised = toolInputSchemaWithMetadata(contract)["~standard"];
  const inputSchema = {
    "~standard": {
      version: advertised.version,
      vendor: vendor ?? advertised.vendor,
      jsonSchema: advertised.jsonSchema,
      validate,
    },
  };
  return {
    title: contract.title,
    description: describeToolPrerequisite(
      contract.description,
      contract.availability,
    ),
    inputSchema: registerToolInput(inputSchema, contract.inputSchema),
    outputSchema: toolOutputSchemaWithMetadata(contract),
    annotations: contract.annotations,
    ...(family === undefined
      ? {}
      : { _meta: { [REA_MCP_META_KEY]: { family } } }),
  };
};

export const toolRegistrationOptions = <Contract extends ToolContract>(
  contract: Contract,
) =>
  registrationOptions<
    Contract,
    z.input<Contract["inputSchema"]>,
    EvidenceRequestFrameInput<z.output<Contract["inputSchema"]>>
  >(
    contract,
    getEvidenceInputContract<Contract["inputSchema"]>(contract.inputSchema)
      .frameSchema["~standard"].validate,
  );

export const applicationToolRegistrationOptions = <
  Contract extends ToolContract,
>(
  contract: Contract,
) =>
  registrationOptions(
    contract,
    (value: unknown) => ({ value }),
    "rea-application",
  );

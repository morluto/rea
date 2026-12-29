import { z } from "zod";

import { DISCOVER_TOOLS } from "../../src/contracts/catalog/catalogDiscovery.js";
import {
  TOOL_CONTRACTS,
  toolContractEntry,
} from "../../src/contracts/toolContracts.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "../../src/contracts/toolSchemaMetadata.js";

const contractNamed = (name: string) => {
  const contract = toolContractEntry(name)?.contract;
  if (contract === undefined) throw new Error(`No tool contract named ${name}`);
  return contract;
};

export const outputProjection = (name: string) => {
  if (name === DISCOVER_TOOLS.name)
    return () => z.toJSONSchema(DISCOVER_TOOLS.outputSchema, { io: "output" });
  const contract = contractNamed(name);
  return () => advertisedOutputJsonSchema(contract);
};

export const canonicalInputSchema = (name: string): Record<string, unknown> =>
  advertisedInputJsonSchema(contractNamed(name));

export function* canonicalSchemas() {
  for (const { name } of TOOL_CONTRACTS)
    yield {
      name,
      input: canonicalInputSchema(name),
      output: outputProjection(name)(),
    };
  const { name } = DISCOVER_TOOLS;
  yield { name, output: outputProjection(name)() };
}

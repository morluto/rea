import { z } from "zod";

import { DISCOVER_TOOLS } from "../../src/contracts/catalog/catalogDiscovery.js";
import { toolContractEntry } from "../../src/contracts/toolContracts.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "../../src/contracts/toolSchemaMetadata.js";

const contractNamed = (name: string) => {
  const contract = toolContractEntry(name)?.contract;
  if (contract === undefined) throw new Error(`No tool contract named ${name}`);
  return contract;
};

const outputProjection = (name: string) => {
  if (name === DISCOVER_TOOLS.name)
    return () => z.toJSONSchema(DISCOVER_TOOLS.outputSchema, { io: "output" });
  const contract = contractNamed(name);
  return () => advertisedOutputJsonSchema(contract);
};

export const canonicalOutputSchema = (name: string): Record<string, unknown> =>
  outputProjection(name)();

export const canonicalInputSchema = (name: string): Record<string, unknown> =>
  advertisedInputJsonSchema(contractNamed(name));

export const lazyCanonicalToolDefinition = <
  Tool extends { readonly name: string },
>(
  tool: Tool,
) => {
  const project = outputProjection(tool.name);
  let definition:
    | (Tool & { outputSchema: Record<string, unknown> })
    | undefined;
  return () => (definition ??= { ...tool, outputSchema: project() });
};

export const withCanonicalOutputSchema = <
  Tool extends { readonly name: string },
>(
  tool: Tool,
) => lazyCanonicalToolDefinition(tool)();

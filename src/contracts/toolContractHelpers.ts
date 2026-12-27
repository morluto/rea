import { z } from "zod";

import { requestExamples } from "./deferredToolExample.js";
import { TOOL_EXAMPLE_OVERRIDES } from "./toolContractExamples.js";
import type { ToolExample } from "./toolContractTypes.js";

export const document = z
  .string()
  .optional()
  .describe(
    "The active target's provider document name; use open_binary to switch targets",
  );
export const address = z
  .string()
  .min(1)
  .describe(
    "A provider-normalized address; default memory uses 0x-prefixed hexadecimal",
  );
export const optionalAddress = address.optional();
export const procedure = z
  .string()
  .min(1)
  .describe("The procedure name or address");

export const examplesFor = (
  name: string,
  inputSchema: z.ZodObject,
): readonly ToolExample[] =>
  requestExamples(name, () =>
    inputSchema.parse(TOOL_EXAMPLE_OVERRIDES[name] ?? {}),
  );

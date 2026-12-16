import { z } from "zod";

import { procedure } from "./toolContractHelpers.js";

export const functionInstructionInputSchema = z.object({
  procedure,
  document: z.string().optional().describe("The document name"),
});

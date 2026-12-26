import { z } from "zod";

export const nativeProcedureInputSchema = z.strictObject({
  procedure: z.string().min(1).describe("A procedure name or address"),
});

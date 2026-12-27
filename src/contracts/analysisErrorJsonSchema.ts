import { z } from "zod";

import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";

export const analysisErrorJsonSchema = z.toJSONSchema(
  analysisErrorProjectionSchema,
);

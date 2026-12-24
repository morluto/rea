import { z } from "zod";
import { digestSchema } from "./digests.js";

export const artifactReportSourceSchema = (bytes: z.ZodNumber) =>
  z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes,
  });

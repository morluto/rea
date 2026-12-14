import { z } from "zod";
import { digestSchema } from "./digests.js";

/** Identity of the input artifact as recorded by an inspection report. */
export const artifactReportSourceSchema = (bytes: z.ZodNumber) =>
  z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes,
  });

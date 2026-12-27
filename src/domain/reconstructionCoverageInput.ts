import { z } from "zod";
import {
  reconstructionBoundaryIdSchema,
  reconstructionCoverageDataSchema,
} from "./reconstructionCoverage.js";

export const reconstructionCoverageEvaluationInputSchema = z.strictObject({
  coverage: reconstructionCoverageDataSchema,
  boundary_id: reconstructionBoundaryIdSchema,
});

export const reconstructionCoverageRequestSchema =
  reconstructionCoverageEvaluationInputSchema.extend({
    coverage: z.unknown(),
  });

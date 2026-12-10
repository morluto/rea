import { z } from "zod";
import { evidenceInputSchema } from "../domain/evidenceReference.js";
import { artifactFamilyBudgetShape } from "../domain/artifactFamilyClusteringLimits.js";
import { analysisDetailSchema } from "./analysisDetail.js";

const MINIMUM_SHARED_MEMBERS = 2;

/** One labelled inventory observation, inline or retained in this session. */
export const artifactFamilyMemberSchema = z.strictObject({
  label: z
    .string()
    .min(1)
    .describe(
      "Caller label, reported verbatim and never interpreted as identity.",
    ),
  evidence: evidenceInputSchema,
});

/** Strict input boundary for deterministic artifact family clustering. */
export const artifactFamilyClusteringInputSchema = z.strictObject({
  ...artifactFamilyBudgetShape,
  detail: analysisDetailSchema,
  members: z
    .array(artifactFamilyMemberSchema)
    .min(2)
    .describe(
      "Two or more authenticated artifact inventory Evidence records or retained Evidence references.",
    ),
  shared_member_minimum: z
    .number()
    .int()
    .min(MINIMUM_SHARED_MEMBERS)
    .optional()
    .describe(
      "How many members a graph member must appear in to count as shared; omitted means every member.",
    ),
  offset: z
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe("First family row."),
  limit: z
    .number()
    .int()
    .positive()
    .default(100)
    .describe(
      "Maximum family rows returned; the member index is never paged away.",
    ),
});

export type ArtifactFamilyClusteringInput = z.output<
  typeof artifactFamilyClusteringInputSchema
>;

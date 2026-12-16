import { z } from "zod";

import { presentObjectRoot } from "../domain/schemaAnnotations.js";
import {
  NON_BLANK_MESSAGE,
  NON_BLANK_PATTERN,
} from "../domain/stringPatterns.js";

/** Transport-independent request grammar; rendering never executes a workflow. */
export const guidedWorkflowsInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({
    action: z.literal("render"),
    workflow_id: z
      .string()
      .regex(NON_BLANK_PATTERN, NON_BLANK_MESSAGE)
      .describe("Exact guided workflow identifier from the list result"),
    arguments: z
      .record(z.string(), z.string())
      .optional()
      .describe("Caller-supplied string values for the selected workflow"),
  }),
]);

const guidedWorkflowItemSchema = z.strictObject({
  workflow_id: z.string(),
  description: z.string(),
  arguments: z.array(
    z.strictObject({
      name: z.string(),
      description: z.string(),
      required: z.boolean(),
    }),
  ),
});
// Every alternative is an object; the advertised root says so for older MCP codecs.
export const guidedWorkflowsOutputSchema = presentObjectRoot(
  z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("list"),
      workflows: z.array(guidedWorkflowItemSchema),
    }),
    z.strictObject({
      action: z.literal("render"),
      workflow_id: z.string(),
      rendered_prompt: z.string(),
    }),
  ]),
);
export type GuidedWorkflowsResult = z.infer<typeof guidedWorkflowsOutputSchema>;

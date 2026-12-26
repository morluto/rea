import { z } from "zod";

import {
  isToolFamilyId,
  TOOL_FAMILY_IDS,
  type ToolFamilyId,
} from "../contracts/toolFamilyIds.js";
import { optionalSettingParser } from "./optionalSetting.js";

export const toolFamiliesConstraint = `REA_MCP_TOOL_FAMILIES must be a non-empty comma-separated subset of the tool family ids: ${TOOL_FAMILY_IDS.join(", ")}.`;

const toolFamilyIdSchema = z.enum(TOOL_FAMILY_IDS);

export const mcpToolFamiliesSchema = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((family) => family.trim())
        .filter((family) => family !== ""),
    ),
  ])
  .refine(
    (families) => families.length > 0 && families.every(isToolFamilyId),
    toolFamiliesConstraint,
  )
  .transform((families): ToolFamilyId[] =>
    families.map((family) => toolFamilyIdSchema.parse(family)),
  );

export type McpToolFamilies = z.infer<typeof mcpToolFamiliesSchema>;

export const parseMcpToolFamilies = optionalSettingParser(
  "REA_MCP_TOOL_FAMILIES",
  mcpToolFamiliesSchema,
  toolFamiliesConstraint,
);

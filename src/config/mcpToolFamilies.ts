import { z } from "zod";

import {
  isToolSelectionId,
  TOOL_SELECTION_IDS,
} from "../contracts/toolFamilyIds.js";
import { optionalSettingParser } from "./optionalSetting.js";

export const toolFamiliesConstraint = `REA_MCP_TOOL_FAMILIES must be a non-empty comma-separated list. Choose from ${TOOL_SELECTION_IDS.join(", ")}.`;
export const mcpToolFamiliesSchema = z.string().transform((value, context) => {
  const ids = [
    ...new Set(
      value
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id !== ""),
    ),
  ];
  if (ids.length > 0 && ids.every(isToolSelectionId)) return ids;
  context.addIssue({ code: "custom", message: toolFamiliesConstraint });
  return z.NEVER;
});
export type McpToolFamilies = z.infer<typeof mcpToolFamiliesSchema>;

export const parseMcpToolFamilies = optionalSettingParser(
  "REA_MCP_TOOL_FAMILIES",
  mcpToolFamiliesSchema,
  toolFamiliesConstraint,
);

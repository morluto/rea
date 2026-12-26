import { z } from "zod";

import { MCP_OUTPUT_SCHEMA_PROFILES } from "../contracts/mcpSchemaPresentation.js";
import { optionalSettingParser } from "./optionalSetting.js";

const profileConstraint =
  'REA_MCP_OUTPUT_SCHEMA_PROFILE must be "off" (default) or "compact". The off profile omits output schemas; compact advertises every output schema within a 4,096-byte budget. The "full" output profile was removed: remove the setting or select "compact". Both keep canonical server-side validation and complete structured content.';

export const mcpOutputSchemaProfileSchema = z.enum(MCP_OUTPUT_SCHEMA_PROFILES, {
  error: profileConstraint,
});

export const parseMcpOutputSchemaProfile = optionalSettingParser(
  "REA_MCP_OUTPUT_SCHEMA_PROFILE",
  mcpOutputSchemaProfileSchema,
  profileConstraint,
);

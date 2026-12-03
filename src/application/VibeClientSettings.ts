import { err, ok, type Result } from "../domain/result.js";
import type { ClientConfigurationDocument } from "./ClientConfigurationDocument.js";
import type { ClientConfigurationFileError } from "./ClientConfigurationFiles.js";

export const VIBE_ENABLE_MCP = "VIBE_ENABLE_MCP";

// Pydantic boolean environment parsing treats these case-insensitive values as false.
const falsyEnvValues = new Set(["0", "false", "f", "n", "no", "off"]);

export const vibeMcpEnvDisabled = (
  environment: Readonly<NodeJS.ProcessEnv>,
): boolean => {
  const value = environment[VIBE_ENABLE_MCP]?.trim().toLowerCase();
  return value !== undefined && falsyEnvValues.has(value);
};

/**
 * Evaluate Mistral Vibe CLI's `enable_mcp` setting in `config.toml` and
 * `VIBE_ENABLE_MCP`. When disabled, Vibe blocks MCP tools and native MCP
 * registration commands, so setup must not report a usable registration.
 */
export const readVibeMcpPolicyBlock = (
  configPath: string,
  userDocument: ClientConfigurationDocument | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
): Result<string | undefined, ClientConfigurationFileError> => {
  const setting = userDocument?.document.enable_mcp;
  if (setting !== undefined && typeof setting !== "boolean")
    return err({
      kind: "malformed",
      path: configPath,
      detail: `Mistral Vibe CLI setting enable_mcp in ${configPath} must be a boolean.`,
    });
  if (setting === false)
    return ok(
      `Mistral Vibe CLI disables MCP with enable_mcp = false in ${configPath}, which blocks MCP tools and native MCP registration commands. Remove enable_mcp = false or set enable_mcp = true (or ask the policy owner if managed) before configuring Mistral Vibe CLI.`,
    );
  if (vibeMcpEnvDisabled(environment))
    return ok(
      `${VIBE_ENABLE_MCP} disables MCP in Mistral Vibe CLI, which blocks MCP tools and native MCP registration commands. Unset ${VIBE_ENABLE_MCP} or set it to true, then restart Mistral Vibe CLI.`,
    );
  return ok(undefined);
};

import type { ArtifactResourceScope } from "../resources/index.js";
import { err, ok, type Result } from "../domain/result.js";
import { clientConfigurationRecordSchema } from "./ClientConfigurationValues.js";
import {
  readConfigurationText,
  type ClientConfigurationFileError,
} from "./ClientConfigurationFiles.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface JunieLocationSettings {
  readonly userConfigPath: string;
  readonly mcpDefaultLocations?: string;
  readonly configLocation?: string;
  readonly configDefaultLocations?: string;
}

export const readJunieLocationBlock = async (
  settings: JunieLocationSettings,
  resources?: ArtifactResourceScope,
): Promise<Result<string | undefined, ClientConfigurationFileError>> => {
  if (settings.mcpDefaultLocations?.toLowerCase() === "false")
    return ok(
      "Junie's default MCP locations are disabled by JUNIE_MCP_DEFAULT_LOCATIONS, so Junie does not load this registration.",
    );
  if (settings.configLocation)
    return ok(
      "Cannot determine Junie's MCP location selection while JUNIE_CONFIG_LOCATION is set. Inspect the additional Junie configuration before registering.",
    );
  if (settings.configDefaultLocations?.toLowerCase() === "false")
    return ok(undefined);
  const read = await readConfigurationText(settings.userConfigPath, resources);
  if (!read.ok)
    return err({
      ...read.error,
      detail: `Cannot inspect Junie's user configuration to determine its MCP locations. ${read.error.detail}`,
    });
  if (read.value === undefined) return ok(undefined);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value);
  } catch (cause: unknown) {
    return err({
      kind: "malformed",
      path: settings.userConfigPath,
      detail: `Cannot parse Junie's user configuration as JSON to determine its MCP locations: ${errorMessage(cause)}`,
    });
  }
  const record = clientConfigurationRecordSchema.safeParse(parsed);
  const value = record.success
    ? record.data["mcp-default-locations"]
    : undefined;
  if (record.success && value === undefined) return ok(undefined);
  if (typeof value !== "boolean")
    return err({
      kind: "malformed",
      path: settings.userConfigPath,
      detail:
        "Junie's user configuration does not establish whether default MCP locations are enabled: mcp-default-locations is not a boolean.",
    });
  return ok(
    value
      ? undefined
      : "Junie's user configuration disables its default MCP locations, so Junie does not load this registration.",
  );
};

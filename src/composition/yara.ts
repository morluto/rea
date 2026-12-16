import { YaraMatchesService } from "../application/yara/YaraMatchesService.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { INSPECT_YARA_MATCHES_OPERATION } from "../domain/yara/yaraMatches.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  YARA_COMMAND_REMEDIATION,
  YARA_COMMAND_SETTING,
  YARA_DEFAULT_COMMANDS,
  YARA_PROVIDER_IDENTITY,
} from "../yara/YaraProviderIdentity.js";
import { YaraMatchesProvider } from "../yara/YaraMatchesProvider.js";
import {
  selectProviderCommand,
  type ProviderCommandIdentity,
} from "./selectProviderCommand.js";

const YARA_COMMAND: ProviderCommandIdentity = {
  providerId: YARA_PROVIDER_IDENTITY.id,
  operation: INSPECT_YARA_MATCHES_OPERATION,
  setting: YARA_COMMAND_SETTING,
  defaultCommand: "yara",
  defaultCommands: YARA_DEFAULT_COMMANDS,
  defaultCommandsMissing:
    "Neither the yara command nor the YARA-X yr command was found on PATH.",
  remediation: YARA_COMMAND_REMEDIATION,
};

/**
 * Compose caller-supplied YARA scanning. Construction performs no lookup,
 * acquisition or target I/O; the command is resolved when a scan starts,
 * before any selected file is read. Without REA_YARA_COMMAND, `yara` is
 * searched first and then YARA-X's `yr`, so a host with only YARA-X needs no
 * setting.
 */
export const createYaraMatchesService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  settings?: AnalysisSettingsReader,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): YaraMatchesService => {
  const snapshot = { ...environment };
  return new YaraMatchesService(
    new YaraMatchesProvider({
      environment: snapshot,
      platform,
      selectCommand: selectProviderCommand(YARA_COMMAND, snapshot, platform),
    }),
    snapshot,
    settings,
  );
};

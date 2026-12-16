import { FlossStringsService } from "../application/floss/FlossStringsService.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { INSPECT_FLOSS_STRINGS_OPERATION } from "../domain/floss/flossStrings.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  FLOSS_COMMAND_REMEDIATION,
  FLOSS_COMMAND_SETTING,
  FLOSS_PROVIDER_IDENTITY,
} from "../floss/FlossProviderIdentity.js";
import { FlossStringsProvider } from "../floss/FlossStringsProvider.js";
import {
  selectProviderCommand,
  type ProviderCommandIdentity,
} from "./selectProviderCommand.js";

const FLOSS_COMMAND: ProviderCommandIdentity = {
  providerId: FLOSS_PROVIDER_IDENTITY.id,
  operation: INSPECT_FLOSS_STRINGS_OPERATION,
  setting: FLOSS_COMMAND_SETTING,
  defaultCommand: "floss",
  remediation: FLOSS_COMMAND_REMEDIATION,
};

export const createFlossStringsService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  settings?: AnalysisSettingsReader,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): FlossStringsService => {
  const snapshot = { ...environment };
  return new FlossStringsService(
    new FlossStringsProvider({
      environment: snapshot,
      platform,
      selectCommand: selectProviderCommand(FLOSS_COMMAND, snapshot, platform),
    }),
    snapshot,
    settings,
  );
};

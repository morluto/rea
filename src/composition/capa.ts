import { CapaMatchesService } from "../application/capa/CapaMatchesService.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { INSPECT_CAPA_MATCHES_OPERATION } from "../domain/capa/capaMatches.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  CAPA_COMMAND_REMEDIATION,
  CAPA_COMMAND_SETTING,
  CAPA_PROVIDER_IDENTITY,
} from "../capa/CapaProviderIdentity.js";
import { CapaMatchesProvider } from "../capa/CapaMatchesProvider.js";
import {
  selectProviderCommand,
  type ProviderCommandIdentity,
} from "./selectProviderCommand.js";

const CAPA_COMMAND: ProviderCommandIdentity = {
  providerId: CAPA_PROVIDER_IDENTITY.id,
  operation: INSPECT_CAPA_MATCHES_OPERATION,
  setting: CAPA_COMMAND_SETTING,
  defaultCommand: "capa",
  remediation: CAPA_COMMAND_REMEDIATION,
};

/**
 * Compose caller-supplied capa analysis. Construction performs no lookup,
 * acquisition or target I/O; the command is resolved when a run starts,
 * before any selected file is read.
 */
export const createCapaMatchesService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  settings?: AnalysisSettingsReader,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): CapaMatchesService => {
  const snapshot = { ...environment };
  return new CapaMatchesService(
    new CapaMatchesProvider({
      environment: snapshot,
      platform,
      selectCommand: selectProviderCommand(CAPA_COMMAND, snapshot, platform),
    }),
    snapshot,
    settings,
  );
};

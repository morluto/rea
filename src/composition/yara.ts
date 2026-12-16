import { YaraMatchesService } from "../application/yara/YaraMatchesService.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { err } from "../domain/result.js";
import { INSPECT_YARA_MATCHES_OPERATION } from "../domain/yara/yaraMatches.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  YARA_COMMAND_REMEDIATION,
  YARA_COMMAND_SETTING,
  YARA_DEFAULT_COMMANDS,
  YARA_PROVIDER_IDENTITY,
} from "../yara/YaraProviderIdentity.js";
import {
  YaraMatchesProvider,
  type YaraCommandSelection,
} from "../yara/YaraMatchesProvider.js";
import {
  providerCommandFailureReason,
  resolveProviderCommand,
} from "./selectProviderCommand.js";

const commandUnavailable = (
  reason: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    YARA_PROVIDER_IDENTITY.id,
    INSPECT_YARA_MATCHES_OPERATION,
    reason,
    {
      userMessage: `${reason} ${YARA_COMMAND_REMEDIATION}`,
      remediationAction: YARA_COMMAND_REMEDIATION,
    },
  );

/**
 * Bind the configured yara executable before any selected file is read, so a
 * missing command never costs a private copy of the target. Relative paths
 * are resolved against the caller's working directory before the provider
 * switches the child to the filesystem root; bare names are resolved on PATH.
 * Without REA_YARA_COMMAND, `yara` is searched first and then YARA-X's `yr`,
 * so a host with only YARA-X needs no setting.
 */
const selectYaraCommand =
  (
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
  ): YaraCommandSelection =>
  () => {
    const configured = environment[YARA_COMMAND_SETTING];
    if (configured?.trim() === "")
      return err(
        commandUnavailable(`${YARA_COMMAND_SETTING} is set but empty.`),
      );
    for (const command of configured === undefined
      ? YARA_DEFAULT_COMMANDS
      : [configured]) {
      const resolved = resolveProviderCommand(command, environment, platform);
      if (resolved.ok) return resolved;
      if (resolved.error.kind !== "not_found")
        return err(
          commandUnavailable(
            providerCommandFailureReason("yara", command, resolved.error),
          ),
        );
    }
    return err(
      commandUnavailable(
        configured === undefined
          ? `Neither the yara command nor the YARA-X yr command was found on PATH.`
          : providerCommandFailureReason("yara", configured, {
              kind: "not_found",
            }),
      ),
    );
  };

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
      selectCommand: selectYaraCommand(snapshot, platform),
    }),
    snapshot,
    settings,
  );
};

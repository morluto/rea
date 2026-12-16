import { posix } from "node:path";

import { YaraMatchesService } from "../application/yara/YaraMatchesService.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { err, ok, type Result } from "../domain/result.js";
import { INSPECT_YARA_MATCHES_OPERATION } from "../domain/yara/yaraMatches.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { posixPathCandidates } from "../process/executableSearch.js";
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
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";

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

/** Why a command could not be resolved: absent, or refused outright. */
type CommandResolution = Result<
  string,
  | { readonly kind: "not_found" }
  | {
      readonly kind: "refused";
      readonly error: AnalysisCapabilityUnavailableError;
    }
>;

const notFound: CommandResolution = err({ kind: "not_found" });
const refused = (reason: string): CommandResolution =>
  err({ kind: "refused", error: commandUnavailable(reason) });

const resolvePosixYaraCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): CommandResolution => {
  if (command.includes("/")) {
    const path = posix.isAbsolute(command)
      ? command
      : absoluteCallerPath(command, { platform });
    return isExecutableFileSync(path)
      ? ok(path)
      : refused(
          `The yara command ${path} was not found or is not an executable file.`,
        );
  }
  for (const { path } of posixPathCandidates(
    command,
    environment.PATH ?? "/usr/bin:/bin",
    { relativeEntries: "resolve", workingDirectory: posix.sep },
  ))
    if (isExecutableFileSync(path)) return ok(path);
  return notFound;
};

/** Resolve one command for the host, as the launch would find it. */
const resolveYaraCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): CommandResolution => {
  if (platform !== "win32")
    return resolvePosixYaraCommand(command, environment, platform);
  const resolved = resolveWindowsProviderExecutable(command, environment);
  if (resolved.ok) return resolved;
  return resolved.error.kind === "not_found"
    ? notFound
    : refused(
        `PATHEXT contains an invalid extension (${resolved.error.extension}).`,
      );
};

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
      const resolved = resolveYaraCommand(command, environment, platform);
      if (resolved.ok) return resolved;
      if (resolved.error.kind === "refused") return err(resolved.error.error);
    }
    return err(
      commandUnavailable(
        configured === undefined
          ? `Neither the yara command nor the YARA-X yr command was found on PATH.`
          : `The yara command ${configured} was not found on PATH.`,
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

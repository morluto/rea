import { posix } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { posixPathCandidates } from "../process/executableSearch.js";
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";

export interface ProviderCommandIdentity {
  readonly providerId: string;
  readonly operation: string;
  readonly setting: string;
  readonly defaultCommand: string;
  readonly remediation: string;
}

const commandUnavailable = (
  identity: ProviderCommandIdentity,
  reason: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    identity.providerId,
    identity.operation,
    reason,
    {
      userMessage: `${reason} ${identity.remediation}`,
      remediationAction: identity.remediation,
    },
  );

export type ProviderCommandLookupFailure =
  | { readonly kind: "not_found" }
  | { readonly kind: "not_executable"; readonly path: string }
  | { readonly kind: "invalid_extension"; readonly extension: string };

const resolvePosixProviderCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<string, ProviderCommandLookupFailure> => {
  if (command.includes("/")) {
    const path = posix.isAbsolute(command)
      ? command
      : absoluteCallerPath(command, { platform });
    return isExecutableFileSync(path)
      ? ok(path)
      : err({ kind: "not_executable", path });
  }
  for (const { path } of posixPathCandidates(
    command,
    environment.PATH ?? "/usr/bin:/bin",
    { relativeEntries: "resolve", workingDirectory: posix.sep },
  ))
    if (isExecutableFileSync(path)) return ok(path);
  return err({ kind: "not_found" });
};

export const resolveProviderCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<string, ProviderCommandLookupFailure> =>
  platform === "win32"
    ? resolveWindowsProviderExecutable(command, environment)
    : resolvePosixProviderCommand(command, environment, platform);

export const providerCommandFailureReason = (
  commandName: string,
  command: string,
  failure: ProviderCommandLookupFailure,
): string => {
  switch (failure.kind) {
    case "not_found":
      return `The ${commandName} command ${command} was not found on PATH.`;
    case "not_executable":
      return `The ${commandName} command ${failure.path} was not found or is not an executable file.`;
    case "invalid_extension":
      return `PATHEXT contains an invalid extension (${failure.extension}).`;
  }
};

export const selectProviderCommand =
  (
    identity: ProviderCommandIdentity,
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
  ) =>
  (): Result<string, AnalysisCapabilityUnavailableError> => {
    const command = environment[identity.setting] ?? identity.defaultCommand;
    if (command.trim() === "")
      return err(
        commandUnavailable(identity, `${identity.setting} is set but empty.`),
      );
    const resolved = resolveProviderCommand(command, environment, platform);
    if (resolved.ok) return resolved;
    return err(
      commandUnavailable(
        identity,
        providerCommandFailureReason(
          identity.defaultCommand,
          command,
          resolved.error,
        ),
      ),
    );
  };

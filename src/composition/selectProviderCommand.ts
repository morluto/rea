import { posix } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { posixPathCandidates } from "../process/executableSearch.js";
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";

/** The provider a configured command runs for, and how it is configured. */
export interface ProviderCommandIdentity {
  readonly providerId: string;
  readonly operation: string;
  /** The environment variable that overrides the command. */
  readonly setting: string;
  /** The command used when the setting is absent; it also names the command in messages. */
  readonly defaultCommand: string;
  readonly remediation: string;
}

/** The configured command cannot be launched; every cause has the same recovery. */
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

/** Why a command could not be resolved for launch. */
export type ProviderCommandLookupFailure =
  | { readonly kind: "not_found" }
  | { readonly kind: "not_executable"; readonly path: string }
  | { readonly kind: "invalid_extension"; readonly extension: string };

/**
 * Resolve a POSIX command to the executable file the launch would run. A path
 * is resolved against the caller's working directory; a bare name is searched
 * on the captured PATH as `execvp` searches it from the child's working
 * directory, the filesystem root. A bare name is never returned unresolved.
 */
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
  // Match Node's Unix default search path when PATH is absent; an empty
  // PATH stays empty and names only the working directory.
  for (const { path } of posixPathCandidates(
    command,
    environment.PATH ?? "/usr/bin:/bin",
    { relativeEntries: "resolve", workingDirectory: posix.sep },
  ))
    if (isExecutableFileSync(path)) return ok(path);
  return err({ kind: "not_found" });
};

/** Resolve one provider command for the host, as the launch would find it. */
export const resolveProviderCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<string, ProviderCommandLookupFailure> =>
  platform === "win32"
    ? resolveWindowsProviderExecutable(command, environment)
    : resolvePosixProviderCommand(command, environment, platform);

/** The reason a configured command was refused, for any lookup failure. */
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

/**
 * Bind a provider's configured executable before any selected file is read,
 * so a missing command never costs a private copy of the target. Relative
 * paths are resolved against the caller's working directory before the
 * provider switches the child to the filesystem root; bare names are resolved
 * on PATH.
 */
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

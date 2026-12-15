import { posix } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  isExecutableFileSync,
  isRegularFileSync,
} from "../filesystem/regularFileProbe.js";
import { posixPathCandidates } from "../process/executableSearch.js";
import {
  resolveWindowsProviderExecutable,
  type WindowsExecutableLookup,
} from "./resolveWindowsProviderExecutable.js";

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

/**
 * Resolve a POSIX command to the executable file the launch would run. A path
 * is resolved against the caller's working directory; a bare name is searched
 * on the captured PATH as `execvp` searches it from the child's working
 * directory, the filesystem root. A bare name is never returned unresolved.
 */
const resolvePosixProviderCommand = (
  identity: ProviderCommandIdentity,
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<string, AnalysisCapabilityUnavailableError> => {
  if (command.includes("/")) {
    const path = posix.isAbsolute(command)
      ? command
      : absoluteCallerPath(command, { platform });
    return isExecutableFileSync(path)
      ? ok(path)
      : err(
          commandUnavailable(
            identity,
            `The ${identity.defaultCommand} command ${path} was not found or is not an executable file.`,
          ),
        );
  }
  // Match Node's Unix default search path when PATH is absent; an empty
  // PATH stays empty and names only the working directory.
  for (const { path } of posixPathCandidates(
    command,
    environment.PATH ?? "/usr/bin:/bin",
    { relativeEntries: "resolve", workingDirectory: posix.sep },
  ))
    if (isExecutableFileSync(path)) return ok(path);
  return err(
    commandUnavailable(
      identity,
      `The ${identity.defaultCommand} command ${command} was not found on PATH.`,
    ),
  );
};

/**
 * Whether Windows can launch a resolved command path. libuv tries the path
 * itself when it names an extension and then appends `.com` and `.exe`, so a
 * path that names none of those files cannot start.
 */
const windowsLaunchableFile = (
  path: string,
  isFile: (path: string) => boolean,
): boolean => [path, `${path}.com`, `${path}.exe`].some(isFile);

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
    windowsLookup: WindowsExecutableLookup = {},
  ) =>
  (): Result<string, AnalysisCapabilityUnavailableError> => {
    const command = environment[identity.setting] ?? identity.defaultCommand;
    if (command.trim() === "")
      return err(
        commandUnavailable(identity, `${identity.setting} is set but empty.`),
      );
    if (platform !== "win32")
      return resolvePosixProviderCommand(
        identity,
        command,
        environment,
        platform,
      );
    const resolved = resolveWindowsProviderExecutable(
      command,
      environment,
      windowsLookup,
    );
    if (resolved.ok) {
      // A path-qualified command is resolved without a search; check it here,
      // as the POSIX path does, so a stale path never costs staged copies.
      if (
        windowsLaunchableFile(
          resolved.value,
          windowsLookup.isFile ?? isRegularFileSync,
        )
      )
        return resolved;
      return err(
        commandUnavailable(
          identity,
          `The ${identity.defaultCommand} command ${resolved.value} was not found or is not a file.`,
        ),
      );
    }
    return err(
      commandUnavailable(
        identity,
        resolved.error.kind === "not_found"
          ? `The ${identity.defaultCommand} command ${command} was not found on PATH.`
          : `PATHEXT contains an invalid extension (${resolved.error.extension}).`,
      ),
    );
  };

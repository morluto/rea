import { posix } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { posixPathCandidates } from "../process/executableSearch.js";
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";

/** One caller-configured provider command and how its absence is reported. */
export interface ProviderCommandSpec {
  readonly providerId: string;
  readonly operation: string;
  /** The tool's name in messages, and the command used when none is set. */
  readonly name: string;
  /** The environment variable that selects the command. */
  readonly setting: string;
  readonly remediation: string;
}

/** The configured command cannot be launched; every cause has the same recovery. */
const commandUnavailable = (
  spec: ProviderCommandSpec,
  reason: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    spec.providerId,
    spec.operation,
    reason,
    {
      userMessage: `${reason} ${spec.remediation}`,
      remediationAction: spec.remediation,
    },
  );

/**
 * Resolve a POSIX command to the executable file the launch would run. A path
 * is resolved against the caller's working directory; a bare name is searched
 * on the captured PATH as `execvp` searches it from the child's working
 * directory, the filesystem root. A bare name is never returned unresolved.
 */
const resolvePosixCommand = (
  spec: ProviderCommandSpec,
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
            spec,
            `The ${spec.name} command ${path} was not found or is not an executable file.`,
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
      spec,
      `The ${spec.name} command ${command} was not found on PATH.`,
    ),
  );
};

/**
 * Bind the configured executable before any selected file is read, so a
 * missing command never costs a private copy of the target. Relative paths
 * are resolved against the caller's working directory before the provider
 * switches the child to the filesystem root; bare names are resolved on PATH.
 */
export const selectProviderCommand =
  (
    spec: ProviderCommandSpec,
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
  ): (() => Result<string, AnalysisCapabilityUnavailableError>) =>
  () => {
    const command = environment[spec.setting] ?? spec.name;
    if (command.trim() === "")
      return err(commandUnavailable(spec, `${spec.setting} is set but empty.`));
    if (platform !== "win32")
      return resolvePosixCommand(spec, command, environment, platform);
    const resolved = resolveWindowsProviderExecutable(command, environment);
    if (resolved.ok) return resolved;
    return err(
      commandUnavailable(
        spec,
        resolved.error.kind === "not_found"
          ? `The ${spec.name} command ${command} was not found on PATH.`
          : `PATHEXT contains an invalid extension (${resolved.error.extension}).`,
      ),
    );
  };

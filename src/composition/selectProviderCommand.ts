import { posix } from "node:path";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  isExecutableFileSync,
  isRegularFileSync,
} from "../filesystem/regularFileProbe.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";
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
  /**
   * Bare names searched on PATH, in order, when the setting is absent. The
   * first one found is used; defaults to `defaultCommand` alone.
   */
  readonly defaultCommands?: readonly string[];
  /** Why no default command could be used, when several are searched. */
  readonly defaultCommandsMissing?: string;
  readonly remediation: string;
}

/** Why a command could not be resolved: absent from PATH, or refused outright. */
type CommandResolution = Result<
  string,
  {
    readonly kind: "not_found" | "refused";
    readonly error: AnalysisCapabilityUnavailableError;
  }
>;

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
): CommandResolution => {
  if (command.includes("/")) {
    const path = posix.isAbsolute(command)
      ? command
      : absoluteCallerPath(command, { platform });
    return isExecutableFileSync(path)
      ? ok(path)
      : err({
          kind: "refused",
          error: commandUnavailable(
            identity,
            `The ${identity.defaultCommand} command ${path} was not found or is not an executable file.`,
          ),
        });
  }
  // Match Node's Unix default search path when PATH is absent; an empty
  // PATH stays empty and names only the working directory.
  for (const { path } of posixPathCandidates(
    command,
    environment.PATH ?? "/usr/bin:/bin",
    { relativeEntries: "resolve", workingDirectory: posix.sep },
  ))
    if (isExecutableFileSync(path)) return ok(path);
  return err({
    kind: "not_found",
    error: commandUnavailable(
      identity,
      `The ${identity.defaultCommand} command ${command} was not found on PATH.`,
    ),
  });
};

/**
 * The file Windows would launch for a resolved command path: the path itself
 * when it names an executable extension, otherwise the path with `.com` or
 * `.exe` appended, as src/process/WindowsExecutable resolves it. Owned launches
 * hand this path to `CreateProcessW`, which never appends an extension, so the
 * matching file is returned rather than the path as written.
 */
const windowsLaunchableFile = (
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  isFile: (path: string) => boolean,
): Result<string | undefined, { readonly extension: string }> => {
  const candidates = windowsPathCandidates(path, environment);
  if (!candidates.ok) return candidates;
  for (const candidate of candidates.value)
    if (isFile(candidate.path)) return ok(candidate.path);
  return ok(undefined);
};

/** Resolve one command for the host, as the launch would find it. */
const resolveProviderCommand = (
  identity: ProviderCommandIdentity,
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  windowsLookup: WindowsExecutableLookup,
): CommandResolution => {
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
    const launched = windowsLaunchableFile(
      resolved.value,
      environment,
      windowsLookup.isFile ?? isRegularFileSync,
    );
    if (!launched.ok)
      return err({
        kind: "refused",
        error: commandUnavailable(
          identity,
          `PATHEXT contains an invalid extension (${launched.error.extension}).`,
        ),
      });
    if (launched.value !== undefined) return ok(launched.value);
    return err({
      kind: "refused",
      error: commandUnavailable(
        identity,
        `The ${identity.defaultCommand} command ${resolved.value} was not found or is not a file.`,
      ),
    });
  }
  return resolved.error.kind === "not_found"
    ? err({
        kind: "not_found",
        error: commandUnavailable(
          identity,
          `The ${identity.defaultCommand} command ${command} was not found on PATH.`,
        ),
      })
    : err({
        kind: "refused",
        error: commandUnavailable(
          identity,
          `PATHEXT contains an invalid extension (${resolved.error.extension}).`,
        ),
      });
};

/**
 * Bind a provider's configured executable before any selected file is read,
 * so a missing command never costs a private copy of the target. Relative
 * paths are resolved against the caller's working directory before the
 * provider switches the child to the filesystem root; bare names are resolved
 * on PATH. Without the setting, each default command is searched in order and
 * the first one found is used; a refused command stops the search.
 */
export const selectProviderCommand =
  (
    identity: ProviderCommandIdentity,
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
    windowsLookup: WindowsExecutableLookup = {},
  ) =>
  (): Result<string, AnalysisCapabilityUnavailableError> => {
    const configured = environment[identity.setting];
    if (configured?.trim() === "")
      return err(
        commandUnavailable(identity, `${identity.setting} is set but empty.`),
      );
    const candidates =
      configured === undefined
        ? (identity.defaultCommands ?? [identity.defaultCommand])
        : [configured];
    let missing: AnalysisCapabilityUnavailableError | undefined;
    for (const command of candidates) {
      const resolved = resolveProviderCommand(
        identity,
        command,
        environment,
        platform,
        windowsLookup,
      );
      if (resolved.ok) return resolved;
      if (resolved.error.kind === "refused") return err(resolved.error.error);
      missing ??= resolved.error.error;
    }
    return err(
      configured === undefined &&
        candidates.length > 1 &&
        identity.defaultCommandsMissing !== undefined
        ? commandUnavailable(identity, identity.defaultCommandsMissing)
        : (missing ??
            commandUnavailable(
              identity,
              `The ${identity.defaultCommand} command was not found on PATH.`,
            )),
    );
  };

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

export interface ProviderCommandIdentity {
  readonly providerId: string;
  readonly operation: string;
  readonly setting: string;
  readonly defaultCommand: string;
  readonly defaultCommands?: readonly string[];
  readonly defaultCommandsMissing?: string;
  readonly remediation: string;
}

type CommandResolution = Result<
  string,
  {
    readonly kind: "not_found" | "refused";
    readonly error: AnalysisCapabilityUnavailableError;
  }
>;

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

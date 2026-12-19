import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isQualifiedCallerPath } from "../filesystem/callerPath.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";

export const VINEFLOWER_COMMAND_ENV = "REA_VINEFLOWER_COMMAND";
export type VineflowerCommand = {
  readonly command: string;
  readonly commandSource: "environment" | "path";
};

function* launcherCandidates(
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
) {
  if (platform === "win32") {
    const found = windowsPathCandidates("vineflower.exe", environment);
    if (found.ok) yield* found.value;
    return;
  }
  for (const candidate of posixPathCandidates(
    "vineflower",
    environment.PATH ?? "",
    {
      relativeEntries: "resolve",
    },
  ))
    if (candidate.entry !== "") yield candidate;
}

export const resolveVineflowerCommand = async (
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  operation = "inspect_jvm_decompiler",
): Promise<VineflowerCommand> => {
  const configured = environment[VINEFLOWER_COMMAND_ENV];
  if (configured !== undefined && configured.trim() !== "") {
    if (!isQualifiedCallerPath(configured, platform))
      throw unavailable(
        operation,
        `${VINEFLOWER_COMMAND_ENV} must name an absolute executable path`,
      );
    try {
      if (!(await stat(configured)).isFile())
        throw new Error("Selected launcher is not a regular file");
      await access(configured, constants.X_OK);
    } catch (cause: unknown) {
      throw unavailable(
        operation,
        `Selected Vineflower executable is unavailable: ${configured}`,
        cause,
      );
    }
    return { command: configured, commandSource: "environment" };
  }
  for (const { path } of launcherCandidates(environment, platform)) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return { command: path, commandSource: "path" };
    } catch {
      continue;
    }
  }
  throw unavailable(
    operation,
    `Vineflower was not found on PATH. Install a local launcher and set ${VINEFLOWER_COMMAND_ENV} to its absolute path`,
  );
};

export const parseVineflowerVersion = (
  stdout: string,
  stderr: string,
  operation = "inspect_jvm_decompiler",
): string => {
  const match =
    /(?:^|\n)[^\r\n]*\bVineflower\s+(?:Decompiler\s+)?(\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9._-]+)?)(?:\s|$)/iu.exec(
      `${stdout}\n${stderr}`,
    );
  if (match?.[1] === undefined)
    throw unavailable(
      operation,
      "The selected launcher did not report a Vineflower version in --help output",
    );
  return match[1];
};

const unavailable = (
  operation: string,
  reason: string,
  cause?: unknown,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError("vineflower", operation, reason, {
    cause,
    userMessage: reason,
  });

export const inspectVineflowerAvailability = async ({
  environment,
  platform,
  closing,
  pending,
  signal,
}: {
  environment: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  closing: boolean;
  pending: boolean;
  signal: AbortSignal | undefined;
}): Promise<ProviderAvailability> => {
  if (signal?.aborted) throw cancelledBy("inspect_jvm_decompiler", signal);
  if (closing || pending)
    return {
      status: "unavailable",
      code: "runtime_missing",
      reason: closing
        ? "Provider is closed"
        : "Provider resource cleanup remains pending",
      remediation: closing
        ? "Start a new REA session."
        : "Retry provider cleanup before another JVM analysis.",
      diagnostics: { cleanup_pending: pending },
    };
  try {
    const selected = await resolveVineflowerCommand(environment, platform);
    if (signal?.aborted) throw cancelledBy("inspect_jvm_decompiler", signal);
    return {
      status: "available",
      code: null,
      reason: null,
      diagnostics: {
        command: selected.command,
        command_source: selected.commandSource,
        version_probe: "not_attempted",
      },
    };
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) throw cause;
    const configured = environment.REA_VINEFLOWER_COMMAND;
    const reason =
      cause instanceof AnalysisCapabilityUnavailableError
        ? cause.reason
        : errorMessage(cause);
    return {
      status: "unavailable",
      code:
        configured !== undefined &&
        configured.trim() !== "" &&
        !isQualifiedCallerPath(configured, platform)
          ? "not_configured"
          : "executable_missing",
      reason,
      remediation: `${reason}. Select an absolute Vineflower executable with REA_VINEFLOWER_COMMAND or put vineflower on PATH, then run inspect_jvm_decompiler.`,
      diagnostics: {},
    };
  }
};

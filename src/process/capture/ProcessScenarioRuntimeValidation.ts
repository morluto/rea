import { realpath, stat } from "node:fs/promises";

import { absoluteCallerPath } from "../../filesystem/callerPath.js";

import type { ProcessScenario } from "../../domain/process/processScenario.js";
import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { lookupExecutable } from "../ExecutableLookup.js";
import { mergeEnvironmentOverrides } from "../snapshotEnvironment.js";
import { processCaptureCancelled } from "./ProcessCaptureError.js";
import { reportedSystemCode } from "../../kernel/reportedSystemCode.js";

export const resolveProcessScenarioRuntimePaths = async (
  scenario: ProcessScenario,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform,
): Promise<ProcessScenario> => {
  const selectedWorkingDirectory = absoluteCallerPath(
    scenario.working_directory,
  );
  let workingDirectory: string;
  try {
    workingDirectory = await realpath(selectedWorkingDirectory);
  } catch (cause: unknown) {
    throw (
      hostAccessDenial(selectedWorkingDirectory, cause) ??
      invalidScenarioPath(
        "working_directory",
        `working directory could not be resolved: ${selectedWorkingDirectory}${osFailure(cause)}`,
        cause,
      )
    );
  }
  let workingDirectoryStat;
  try {
    workingDirectoryStat = await stat(workingDirectory);
  } catch (cause: unknown) {
    throw (
      hostAccessDenial(selectedWorkingDirectory, cause) ??
      invalidScenarioPath(
        "working_directory",
        `working directory could not be inspected: ${selectedWorkingDirectory}${osFailure(cause)}`,
        cause,
      )
    );
  }
  if (!workingDirectoryStat.isDirectory())
    throw invalidScenarioPath(
      "working_directory",
      `working directory is not a directory: ${selectedWorkingDirectory}`,
    );
  const executable = await resolveExecutable(
    scenario.executable,
    workingDirectory,
    mergeEnvironmentOverrides(environment, scenario.environment, platform),
    platform,
  );
  const observationPaths = scenario.filesystem_observation_paths.map((path) =>
    absoluteCallerPath(path, { cwd: workingDirectory }),
  );
  return {
    ...scenario,
    executable,
    working_directory: workingDirectory,
    filesystem_observation_paths: observationPaths,
  };
};

const resolveExecutable = async (
  command: string,
  workingDirectory: string,
  searchEnvironment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Promise<string> => {
  const lookup = await lookupExecutable(
    command,
    () => workingDirectory,
    searchEnvironment,
    { platform },
  );
  if (lookup.status === "found") return lookup.path;
  if (lookup.status === "denied")
    throw new AnalysisAccessDeniedError(
      "capture_process_scenario",
      lookup.path,
      lookup.code,
      { cause: lookup.cause },
    );
  if (lookup.status === "no-working-directory")
    throw invalidScenarioPath(
      "working_directory",
      `working directory could not be read: ${workingDirectory}`,
      lookup.cause,
    );
  if (lookup.status === "interrupted")
    throw invalidScenarioPath(
      "executable",
      `executable lookup was interrupted: ${command}`,
    );
  if (lookup.status === "invalid-search-extension")
    throw invalidScenarioPath(
      "executable",
      `executable lookup could not use PATHEXT entry ${JSON.stringify(lookup.extension)}`,
    );
  throw invalidScenarioPath(
    "executable",
    `executable could not be resolved: ${command}; checked ${lookup.checked.join("; ")}`,
  );
};

const invalidScenarioPath = (
  field: "executable" | "working_directory",
  message: string,
  cause?: unknown,
): AnalysisInputError =>
  new AnalysisInputError(
    "capture_process_scenario",
    cause === undefined ? undefined : { cause },
    [{ path: [field], reason: "invalid_value", message }],
  );

const hostAccessDenial = (
  selected: string,
  cause: unknown,
): AnalysisAccessDeniedError | undefined => {
  const code = reportedSystemCode(cause);
  return code === "EACCES" || code === "EPERM"
    ? new AnalysisAccessDeniedError(
        "capture_process_scenario",
        selected,
        code,
        {
          cause,
        },
      )
    : undefined;
};

const osFailure = (cause: unknown): string => {
  const code = reportedSystemCode(cause);
  return code === undefined ? "" : ` (${code})`;
};

export const assertNotCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw processCaptureCancelled(signal.reason);
};

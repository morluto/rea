import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import {
  resolvePosixProviderExecutableBounded,
  resolveWindowsProviderExecutableBounded,
  type BoundedProviderExecutableLookup,
  type ProviderExecutableLookupFailure,
} from "../process/ProviderExecutable.js";
import { RIZIN_COMMAND_REPAIR } from "./RizinProviderIdentity.js";

export const rizinLookupFailure = (
  operation: string,
  command: string,
  failure: ProviderExecutableLookupFailure,
): AnalysisError =>
  new AnalysisInputError(operation, {
    userMessage:
      failure.kind === "not_found"
        ? `Could not find the selected rizin command ${JSON.stringify(command)} on PATH; REA did not search the current directory.`
        : failure.kind === "expired"
          ? `The PATH search for the selected rizin command ${JSON.stringify(command)} did not finish within its wall clock; a stalled filesystem can hold the scan.`
          : `Could not search PATH for the selected rizin command ${JSON.stringify(command)}: PATHEXT entry ${JSON.stringify(failure.extension)} is not a filename extension.`,
    remediationAction: RIZIN_COMMAND_REPAIR.remediationAction,
  });

export const rizinExecutableResolver = (
  platform: NodeJS.Platform,
): BoundedProviderExecutableLookup =>
  platform === "win32"
    ? resolveWindowsProviderExecutableBounded
    : resolvePosixProviderExecutableBounded;

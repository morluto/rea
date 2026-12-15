import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { dirname } from "node:path";
import { constants, type Stats } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";

import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type {
  CanonicalElectronActiveObservationInput,
  ElectronActiveObservationPort,
} from "../../ports/javascript/ElectronActiveObservationPort.js";
import {
  AnalysisAccessDeniedError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  type AnalysisInputIssue,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  electronActiveObservationResultSchema,
  type ElectronActiveObservationInput,
} from "../../domain/javascript/electronActiveObservation.js";
import { err, ok, type Result } from "../../domain/result.js";
import { createElectronActiveEvidence } from "./ElectronActiveEvidence.js";
import {
  completeProviderEvidence,
  parseProviderJsonReport,
} from "../ProviderOperationExecution.js";
import { errorMessage } from "../../kernel/errorMessage.js";

const OPERATION = "capture_electron_scenario" as const;
const PROVIDER_ID = "rea-playwright-electron-active";

type ElectronPathField =
  | "executable_path"
  | "application_path"
  | "application_root";

/**
 * Why a selected path was not admitted. Host permission denial is not
 * malformed caller input: the path may be correct, but REA cannot read it.
 */
type PathAdmissionFailure =
  | {
      readonly kind: "invalid";
      readonly issue: AnalysisInputIssue;
      readonly cause: unknown;
    }
  | { readonly kind: "denied"; readonly error: AnalysisAccessDeniedError };

const hostAccessDenial = (
  selected: string,
  cause: unknown,
): PathAdmissionFailure | undefined => {
  const code: unknown =
    cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "EACCES" || code === "EPERM"
    ? {
        kind: "denied",
        error: new AnalysisAccessDeniedError(OPERATION, selected, code, {
          cause,
        }),
      }
    : undefined;
};

const resolveInputPath = async (
  field: ElectronPathField,
  selected: string,
): Promise<Result<string, PathAdmissionFailure>> => {
  try {
    // Darwin realpath can collapse file/.. even though native lookup rejects
    // that traversal. Admit the selected path before canonicalizing it.
    const metadata = await stat(selected);
    if (field === "application_root" && !metadata.isDirectory()) {
      const cause = new Error("not a directory");
      return err({
        kind: "invalid",
        issue: {
          path: [field],
          reason: "invalid_value",
          message: `application_root ${selected} is not a directory`,
        },
        cause,
      });
    }
    return ok(await realpath(selected));
  } catch (cause: unknown) {
    return err(
      hostAccessDenial(selected, cause) ?? {
        kind: "invalid",
        issue: {
          path: [field],
          reason: "invalid_value",
          message: `Cannot resolve ${field} ${selected}: ${errorMessage(cause)}`,
        },
        cause,
      },
    );
  }
};

/**
 * Resolve the executable and require a launchable regular file before any
 * spawn. Denied resolution or metadata reads are host access failures; a
 * readable file without execute permission is an invalid selection.
 */
const resolveExecutablePath = async (
  selected: string,
): ReturnType<typeof resolveInputPath> => {
  const resolved = await resolveInputPath("executable_path", selected);
  if (!resolved.ok) return resolved;
  let metadata: Stats;
  try {
    metadata = await stat(resolved.value);
  } catch (cause: unknown) {
    return err(
      hostAccessDenial(selected, cause) ?? notExecutable(selected, cause),
    );
  }
  if (!metadata.isFile())
    return err(notExecutable(selected, new Error("not a regular file")));
  if (HOST_PLATFORM.platform !== "win32")
    try {
      await access(resolved.value, constants.X_OK);
    } catch (cause: unknown) {
      return err(notExecutable(selected, cause));
    }
  return resolved;
};

const notExecutable = (
  selected: string,
  cause: unknown,
): PathAdmissionFailure => ({
  kind: "invalid",
  issue: {
    path: ["executable_path"],
    reason: "invalid_value",
    message: `executable_path ${selected} is not an executable file: ${errorMessage(cause)}`,
  },
  cause,
});

/**
 * Admit every selected path before any provider work. Invalid selections are
 * reported together as input issues; a host access denial is reported only
 * when no selection is invalid, because correcting the request comes first.
 */
const canonicalizeInput = async (
  input: ElectronActiveObservationInput,
): Promise<Result<CanonicalElectronActiveObservationInput, AnalysisError>> => {
  const [executable, application, root] = await Promise.all([
    resolveExecutablePath(input.executable_path),
    resolveInputPath("application_path", input.application_path),
    input.application_root === undefined
      ? Promise.resolve(ok(undefined))
      : resolveInputPath("application_root", input.application_root),
  ]);
  if (!executable.ok || !application.ok || !root.ok) {
    const failures = [executable, application, root].flatMap((result) =>
      result.ok ? [] : [result.error],
    );
    const issues = failures.flatMap((failure) =>
      failure.kind === "invalid" ? [failure.issue] : [],
    );
    const denial = failures.find((failure) => failure.kind === "denied");
    if (issues.length === 0 && denial !== undefined) return err(denial.error);
    return err(
      new AnalysisInputError(
        OPERATION,
        {
          cause: new AggregateError(
            failures.map((failure) =>
              failure.kind === "invalid" ? failure.cause : failure.error,
            ),
            "Electron paths could not be resolved",
          ),
        },
        issues,
      ),
    );
  }
  return ok({
    ...input,
    executable_path: executable.value,
    application_path: application.value,
    application_root: root.value ?? dirname(application.value),
  });
};

/** Canonicalize request paths and execute one provider-owned Electron run. */
export const captureElectronScenario = async (
  provider: ElectronActiveObservationPort | undefined,
  input: ElectronActiveObservationInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  if (options.signal?.aborted)
    return err(cancelledBy(OPERATION, options.signal));
  const canonical = await canonicalizeInput(input);
  if (!canonical.ok) return canonical;
  if (options.signal?.aborted)
    return err(cancelledBy(OPERATION, options.signal));
  if (provider === undefined)
    return err(
      new AnalysisCapabilityUnavailableError(
        PROVIDER_ID,
        OPERATION,
        "active Electron observation provider is not configured",
      ),
    );
  const captured = await provider.capture(canonical.value, options);
  if (!captured.ok) return captured;
  const report = parseProviderJsonReport(
    OPERATION,
    captured.value,
    electronActiveObservationResultSchema,
    "Electron provider returned non-JSON active capture data.",
    "Electron provider returned a malformed active capture.",
  );
  if (!report.ok) return report;
  if (
    report.value.facts.application.executable_path !==
      canonical.value.executable_path ||
    report.value.facts.application.application_path !==
      canonical.value.application_path
  )
    return err(
      new AnalysisOutputError(
        OPERATION,
        "Electron provider changed the selected executable or application.",
        { partialObservation: report.value.facts },
      ),
    );
  return completeProviderEvidence(
    createElectronActiveEvidence(
      input,
      report.value.facts,
      provider.identity(),
      canonical.value,
    ),
    options.signal,
  );
};

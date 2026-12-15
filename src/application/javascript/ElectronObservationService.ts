import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ElectronObservationPort } from "../../ports/javascript/ElectronObservationPort.js";
import type { Evidence } from "../../domain/evidence.js";
import type {
  ElectronPageInspection,
  InspectElectronPageInput,
  ListElectronTargetsInput,
} from "../../domain/javascript/electronObservation.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../../domain/result.js";
import { createElectronEvidence } from "./ElectronEvidence.js";
import { jsonObjectSchema, jsonValueSchema } from "../../domain/jsonValue.js";
import {
  electronPageInspectionSchema,
  electronTargetListSchema,
} from "../../domain/javascript/electronObservation.js";
import {
  completeProviderEvidence,
  keepIncompleteObservation,
  parseProviderJsonReport,
} from "../ProviderOperationExecution.js";

/** List local file pages exposed by the explicitly selected endpoint. */
export const listElectronTargets = async (
  provider: ElectronObservationPort | undefined,
  input: ListElectronTargetsInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const ready = requireProvider(provider, "list_electron_targets");
  if (!ready.ok) return ready;
  if (options.signal?.aborted)
    return err(cancelledBy("list_electron_targets", options.signal));
  const result = await ready.value.listTargets(input, options);
  if (!result.ok) return result;
  const report = parseProviderJsonReport(
    "list_electron_targets",
    result.value,
    electronTargetListSchema,
    "Electron provider returned non-JSON target data.",
    "Electron provider returned a malformed target list.",
  );
  if (!report.ok) return report;
  return completeProviderEvidence(
    createElectronEvidence(
      "list_electron_targets",
      input,
      report.value,
      ready.value.identity(),
    ),
    options.signal,
  );
};

/** Inspect one local file page from the explicitly selected endpoint. */
export const inspectElectronPage = async (
  provider: ElectronObservationPort | undefined,
  input: InspectElectronPageInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const ready = requireProvider(provider, "inspect_electron_page");
  if (!ready.ok) return ready;
  if (options.signal?.aborted)
    return err(cancelledBy("inspect_electron_page", options.signal));
  const result = await ready.value.inspectPage(input, options);
  if (!result.ok) {
    const partial = jsonObjectSchema.safeParse(result.error.partialObservation);
    if (partial.success && partial.data.kind === "electron-page-observation") {
      const report = electronPageInspectionSchema.safeParse(
        partial.data.inspection,
      );
      if (report.success) {
        const mismatch = pageSelectionFailure(input, report.data);
        if (mismatch === undefined) {
          const inspection = {
            ...report.data,
            limitations: [
              ...report.data.limitations,
              partial.data.cleanup === "transport-closed"
                ? "REA closed its CDP transport; this does not imply target shutdown."
                : "CDP transport cleanup remains incomplete.",
            ],
          } satisfies ElectronPageInspection;
          result.error.partialObservation = createElectronEvidence(
            "inspect_electron_page",
            input,
            {
              source: jsonValueSchema.parse(partial.data.inspection),
              facts: inspection,
            },
            ready.value.identity(),
          );
          return result;
        }
        result.error.retainSecondaryFailure(mismatch);
      }
    }
    return err(
      keepIncompleteObservation(
        result.error,
        "inspect_electron_page",
        "Electron provider retained a non-JSON incomplete observation.",
      ),
    );
  }
  const report = parseProviderJsonReport(
    "inspect_electron_page",
    result.value,
    electronPageInspectionSchema,
    "Electron provider returned non-JSON page data.",
    "Electron provider returned a malformed page inspection.",
  );
  if (!report.ok) return report;
  const mismatch = pageSelectionFailure(input, report.value.facts);
  if (mismatch !== undefined)
    return err(mismatch.retainPartialObservation(report.value.facts));
  return completeProviderEvidence(
    createElectronEvidence(
      "inspect_electron_page",
      input,
      report.value,
      ready.value.identity(),
    ),
    options.signal,
  );
};

/** Retained facts must describe the page and window the caller selected. */
const pageSelectionFailure = (
  input: InspectElectronPageInput,
  report: ElectronPageInspection,
): AnalysisOutputError | undefined =>
  report.target.target_id !== input.target_id ||
  report.capture_window.observation_ms !== input.observation_ms
    ? new AnalysisOutputError(
        "inspect_electron_page",
        "Electron provider changed the selected page or observation window.",
      )
    : undefined;

const requireProvider = (
  provider: ElectronObservationPort | undefined,
  operation: "list_electron_targets" | "inspect_electron_page",
): Result<ElectronObservationPort, AnalysisError> =>
  provider === undefined
    ? err(
        new AnalysisCapabilityUnavailableError(
          "rea-cdp-electron",
          operation,
          "Electron observation provider is not configured",
        ),
      )
    : ok(provider);

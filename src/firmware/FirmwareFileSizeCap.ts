import { FIRMWARE_STAGING_BUDGETS } from "../domain/firmware/firmwareAnalysis.js";
import { extractionReportBytes, FIRMWARE_LIMITS } from "./FirmwareRelease.js";

export interface FirmwareOutputBudget {
  readonly bytes: number;
  readonly entries: number;
}

export interface FirmwareFileSizeCap {
  readonly bytes: number;
  readonly reportBytes: number;
  readonly reportLimit: "host" | "allowance" | "both";
  readonly hostBound: boolean;
  readonly budget: FirmwareOutputBudget | undefined;
}

export const firmwareFileSizeCap = (
  hostBytes: number,
  budget?: FirmwareOutputBudget,
): FirmwareFileSizeCap => {
  const reportBytes =
    budget === undefined
      ? FIRMWARE_LIMITS.reportBytes
      : extractionReportBytes(budget.entries);
  const selected =
    Math.max(budget?.bytes ?? 0, reportBytes, FIRMWARE_LIMITS.diagnosticBytes) +
    1;
  const hostReportBytes = Math.max(0, hostBytes - 1);
  return {
    bytes: Math.min(hostBytes, selected),
    reportBytes: Math.min(reportBytes, hostReportBytes),
    reportLimit:
      hostReportBytes < reportBytes
        ? "host"
        : hostReportBytes === reportBytes
          ? "both"
          : "allowance",
    hostBound: hostBytes <= selected,
    budget,
  };
};

export const inheritedFileSizeRecovery = (bytes: number): string =>
  `REA inherited a ${String(bytes)}-byte file-size limit (RLIMIT_FSIZE). Raise the file-size limit REA inherits (for example ulimit -f in the launching shell or service) above the largest file the extraction needs.`;

const raiseBudget = (
  field: keyof typeof FIRMWARE_STAGING_BUDGETS,
  value: number,
): string =>
  value < FIRMWARE_STAGING_BUDGETS[field].maximum
    ? `increase ${field} above ${String(value)}`
    : `${field} is already at its maximum of ${String(value)}, so choose a smaller range or a lower max_depth`;

const UNCHANGED_REQUEST =
  "analysis_timeout_ms does not raise it. Repeating the unchanged request fails the same way.";

const NO_OVERRIDE = "This release has no runtime override.";

export const firmwareFileSizeFact = (cap: FirmwareFileSizeCap): string => {
  const source = cap.hostBound
    ? ", set by the file-size limit REA inherited"
    : cap.budget === undefined
      ? ""
      : ", one byte above the larger of max_output_bytes and the report allowance for max_output_files";
  return `The file-size allowance is ${String(cap.bytes)} bytes${source}.`;
};

export const firmwareFileSizeRecovery = (cap: FirmwareFileSizeCap): string =>
  [
    firmwareFileSizeFact(cap),
    ...(cap.hostBound ? [inheritedFileSizeRecovery(cap.bytes)] : []),
    ...(cap.budget === undefined
      ? cap.hostBound
        ? []
        : [NO_OVERRIDE]
      : [
          `The signal does not say which file reached it. If it was an extracted file, ${raiseBudget("max_output_bytes", cap.budget.bytes)}. If it was the report, ${raiseBudget("max_output_files", cap.budget.entries)}.`,
        ]),
    UNCHANGED_REQUEST,
  ].join(" ");

export const firmwareReportSizeRecovery = (
  cap: FirmwareFileSizeCap,
): string => {
  const allowance = `The firmware report allowance is ${String(cap.reportBytes)} bytes`;
  const report =
    cap.reportLimit === "host"
      ? `${allowance}.`
      : cap.budget === undefined
        ? `${allowance}. ${NO_OVERRIDE}`
        : `${allowance} for max_output_files ${String(cap.budget.entries)}. For a larger report, ${raiseBudget("max_output_files", cap.budget.entries)}.`;
  return [
    report,
    ...(cap.reportLimit === "allowance"
      ? []
      : [inheritedFileSizeRecovery(cap.bytes)]),
    UNCHANGED_REQUEST,
  ].join(" ");
};

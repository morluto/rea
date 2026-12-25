import {
  isExecutableFileSync,
  isRegularFileSync,
} from "../filesystem/regularFileProbe.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import { isAbsolute } from "node:path";

import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";

import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisArtifactChangedError,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { isQualifiedCallerPath } from "../filesystem/callerPath.js";

export interface WiresharkExecutableIdentity {
  readonly bytes: number;
  readonly sha256: string;
}

export const wiresharkExecutableIdentity = (snapshot: {
  readonly bytes: Uint8Array | number;
  readonly sha256: string;
}): WiresharkExecutableIdentity => ({
  bytes:
    typeof snapshot.bytes === "number"
      ? snapshot.bytes
      : snapshot.bytes.byteLength,
  sha256: snapshot.sha256,
});

export const assertWiresharkExecutableIdentity = (
  operation: string,
  path: string,
  expected: WiresharkExecutableIdentity,
  actual: WiresharkExecutableIdentity,
  options?: AnalysisErrorOptions,
): void => {
  if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)
    throw new AnalysisArtifactChangedError(
      operation,
      path,
      "The selected Wireshark executable changed during analysis.",
      options,
    );
};

export const TSHARK_COMMAND_ENV = "REA_TSHARK_COMMAND";
export const CAPINFOS_COMMAND_ENV = "REA_CAPINFOS_COMMAND";

const PCAP_TOOL_STEPS = `Supply Wireshark 4.x or 5.x tshark and capinfos on PATH or through absolute ${TSHARK_COMMAND_ENV} and ${CAPINFOS_COMMAND_ENV}; REA does not install them.`;
export const PCAP_TOOL_REMEDIATION = toolSetupRemediation(
  "tshark",
  PCAP_TOOL_STEPS,
);

export const pcapToolUnavailable = (
  operation: string,
  reason: string,
  options?: AnalysisErrorOptions,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError("pcap", operation, reason, {
    remediationAction: PCAP_TOOL_REMEDIATION,
    ...options,
    userMessage: /[.!?]$/u.test(reason) ? reason : `${reason}.`,
  });

export interface WiresharkToolSelection {
  readonly command: string;
  readonly source: "environment" | "path";
}

export interface PcapToolSelection {
  readonly tshark: WiresharkToolSelection;
  readonly capinfos: WiresharkToolSelection;
}

const TOOL_COMMAND_ENV = {
  tshark: TSHARK_COMMAND_ENV,
  capinfos: CAPINFOS_COMMAND_ENV,
} as const;

export const selectWiresharkTool = (
  environment: Readonly<Record<string, string | undefined>>,
  tool: "tshark" | "capinfos",
  platform?: NodeJS.Platform,
): WiresharkToolSelection => {
  const key = TOOL_COMMAND_ENV[tool];
  const configured = environment[key];
  if (configured === undefined || configured.trim() === "")
    return { command: tool, source: "path" };
  if (!isQualifiedCallerPath(configured, platform))
    throw new PcapConfigurationFailure(
      `${tool}_not_absolute`,
      `${key} must be an absolute path to the ${tool} binary`,
      { configured },
    );
  return { command: configured, source: "environment" };
};

const locateWiresharkToolOnWindowsPath = (
  tool: string,
  environment: Readonly<Record<string, string | undefined>>,
  isFile: (path: string) => boolean,
): string | undefined => {
  const candidates = windowsPathCandidates(tool, environment, {
    relativeEntries: "skip",
  });
  if (!candidates.ok)
    throw new PcapConfigurationFailure(
      "invalid_pathext",
      "PATHEXT contains an invalid filename extension. Correct PATHEXT or specify the Wireshark tool by absolute path.",
      { extension: candidates.error.extension },
    );
  for (const { path } of candidates.value) if (isFile(path)) return path;
  return undefined;
};

export const resolvePcapTools = (
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  isFile: (path: string) => boolean = isRegularFileSync,
): PcapToolSelection => {
  const selected = {
    tshark: selectWiresharkTool(environment, "tshark", platform),
    capinfos: selectWiresharkTool(environment, "capinfos", platform),
  };
  const locate = (tool: "tshark" | "capinfos"): WiresharkToolSelection => {
    const selection = selected[tool];
    if (selection.source === "environment") return selection;
    const command =
      platform === "win32"
        ? locateWiresharkToolOnWindowsPath(tool, environment, isFile)
        : locateWiresharkTool(selection, environment);
    if (command === undefined)
      throw new PcapConfigurationFailure(
        `${tool}_missing`,
        `${tool} was not found in an absolute PATH entry; add it to PATH or set ${TOOL_COMMAND_ENV[tool]} to its absolute path`,
      );
    return { command, source: "path" };
  };
  return { tshark: locate("tshark"), capinfos: locate("capinfos") };
};

export const locateWiresharkTool = (
  selection: WiresharkToolSelection,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  if (selection.source === "environment" || isAbsolute(selection.command))
    return selection.command;
  for (const { path: candidate } of posixPathCandidates(
    selection.command,
    environment.PATH ?? "",
    { relativeEntries: "skip" },
  )) {
    if (isExecutableFileSync(candidate)) return candidate;
  }
  return undefined;
};

export type PcapConfigurationFailureCode =
  | "invalid_pathext"
  | "tshark_not_absolute"
  | "capinfos_not_absolute"
  | "tshark_missing"
  | "capinfos_missing"
  | "tshark_version_unresolved"
  | "capinfos_version_unresolved"
  | "tshark_version_unsupported"
  | "capinfos_version_unsupported";

export class PcapConfigurationFailure extends Error {
  constructor(
    readonly code: PcapConfigurationFailureCode,
    message: string,
    readonly diagnostics: Readonly<Record<string, JsonValue>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const parseWiresharkVersion = (
  stdout: string,
  tool: "tshark" | "capinfos",
): string | null => {
  const line = stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry !== "");
  const parsed =
    line === undefined
      ? null
      : new RegExp(`^${tool} \\(Wireshark\\) (\\d+)\\.\\d+\\.\\d+`, "iu").exec(
          line,
        );
  if (parsed === null || line === undefined) return null;
  if (parsed[1] !== "4" && parsed[1] !== "5")
    throw new PcapConfigurationFailure(
      `${tool}_version_unsupported`,
      "Packet capture inspection currently requires Wireshark 4.x or 5.x tools; select an installation with the admitted output profile.",
      { version: line },
    );
  return line;
};

export interface PcapClientIdentity {
  readonly tsharkVersion: string | null;
  readonly capinfosVersion: string | null;
}

export const inspectPcapClient = async (
  selection: PcapToolSelection,
  probe: (command: string) => Promise<string>,
): Promise<PcapClientIdentity> => ({
  tsharkVersion: parseWiresharkVersion(
    await probe(selection.tshark.command),
    "tshark",
  ),
  capinfosVersion: parseWiresharkVersion(
    await probe(selection.capinfos.command),
    "capinfos",
  ),
});

const rejectionCodeOf = (
  code: PcapConfigurationFailureCode,
): ProviderRejectionCode =>
  code.includes("missing")
    ? "executable_missing"
    : code.includes("unsupported")
      ? "unsupported_version"
      : code === "invalid_pathext" || code.includes("not_absolute")
        ? "not_configured"
        : "version_unresolved";

export const pcapConfigurationAvailability = (
  cause: PcapConfigurationFailure,
): ProviderAvailability => ({
  status: "unavailable",
  code: rejectionCodeOf(cause.code),
  reason: cause.message,
  remediation: PCAP_TOOL_REMEDIATION,
  diagnostics: { ...cause.diagnostics },
});

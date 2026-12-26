import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";

export const sigrokHostSupported = (platform: NodeJS.Platform): boolean =>
  platform === "linux";

export const SIGROK_UNSUPPORTED_HOST_REASON =
  "Signal decoding requires an enforceable native memory bound: Linux with util-linux prlimit. This host's signal-recording boundary remains unsupported.";

export const SIGROK_HOST_REMEDIATION =
  "Run signal decoding on Linux with util-linux prlimit; no REA setting makes this host support it.";

export const sigrokUnsupportedHostError = (
  operation: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    "sigrok-recording",
    operation,
    SIGROK_UNSUPPORTED_HOST_REASON,
    {
      userMessage: SIGROK_UNSUPPORTED_HOST_REASON,
      remediationAction: SIGROK_HOST_REMEDIATION,
    },
  );

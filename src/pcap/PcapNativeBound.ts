import { basename } from "node:path";
import { BOUNDED_PRODUCER_LIMITS } from "../domain/producerResourceLimits.js";
import {
  pcapCaptureHostSupported,
  PCAP_CAPTURE_HOST_REMEDIATION,
  PCAP_CAPTURE_UNSUPPORTED_HOST_REASON,
} from "../domain/pcap/pcapAnalysis.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import type { ArtifactAnalysisResources } from "../process/ArtifactAnalysisResources.js";
import {
  prepareLinuxLimiter,
  PRLIMIT_COMMAND_ENV,
  type LimiterProbe,
} from "../process/LinuxLimiterAdmission.js";
import type { runPcapCommand } from "./PcapCommand.js";

export const pcapCaptureHostRefusal = (
  platform: NodeJS.Platform,
  operation: "inspect_pcap_client" | "inspect_pcap_capture",
): AnalysisCapabilityUnavailableError | undefined =>
  pcapCaptureHostSupported(platform)
    ? undefined
    : new AnalysisCapabilityUnavailableError(
        "pcap",
        operation,
        PCAP_CAPTURE_UNSUPPORTED_HOST_REASON,
        {
          userMessage: PCAP_CAPTURE_UNSUPPORTED_HOST_REASON,
          remediationAction: PCAP_CAPTURE_HOST_REMEDIATION,
        },
      );

export type PcapLimitedExitStage =
  | { readonly stage: "tool" }
  | { readonly stage: "tool-launch"; readonly refusal: "missing" | "denied" }
  | { readonly stage: "limiter" };

export const attributePcapLimitedExit = (
  limiterInvocationPath: string,
  exit: {
    readonly exitCode: number | null | undefined;
    readonly signal: string | null | undefined;
    readonly stderr: string;
  },
): PcapLimitedExitStage => {
  const prefix = `${basename(limiterInvocationPath)}: `;
  if (
    (exit.signal !== null && exit.signal !== undefined) ||
    !exit.stderr.startsWith(prefix)
  )
    return { stage: "tool" };
  if (
    (exit.exitCode === 126 || exit.exitCode === 127) &&
    exit.stderr.startsWith(`${prefix}failed to execute `)
  )
    return {
      stage: "tool-launch",
      refusal: exit.exitCode === 127 ? "missing" : "denied",
    };
  return exit.exitCode === 1 ? { stage: "limiter" } : { stage: "tool" };
};

const PCAP_CPU_SECONDS = 300;

export const preparePcapNativeBound = async (
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
  resources: ArtifactAnalysisResources,
  probe: LimiterProbe,
  signal?: AbortSignal,
  operation:
    | "inspect_pcap_client"
    | "inspect_pcap_capture" = "inspect_pcap_capture",
): Promise<{
  nativeBound: NonNullable<Parameters<typeof runPcapCommand>[0]["nativeBound"]>;
  limitations: readonly string[];
}> => {
  if (platform === "win32") {
    return {
      nativeBound: {
        memoryLimitBytes: BOUNDED_PRODUCER_LIMITS.address_space_bytes,
      },
      limitations: [
        "Each owned Windows tool tree has a 1 GiB Job Object committed-memory limit; this is not a machine-wide quota.",
      ],
    };
  }
  const hostRefusal = pcapCaptureHostRefusal(platform, operation);
  if (hostRefusal !== undefined) throw hostRefusal;
  const limiter = await prepareLinuxLimiter({
    environment,
    configurationKey: PRLIMIT_COMMAND_ENV,
    subject: "processing capture bytes",
    resources,
    probe,
    signal,
    operation,
    ceilings: {
      address_space_bytes: BOUNDED_PRODUCER_LIMITS.address_space_bytes,
      file_bytes: BOUNDED_PRODUCER_LIMITS.file_bytes,
      cpu_seconds: PCAP_CPU_SECONDS,
    },
    provider: "pcap",
  });
  const { limits } = limiter;
  return {
    nativeBound: {
      limiter: { command: limiter.command, arguments: limiter.arguments },
    },
    limitations: [
      `Linux prlimit preserves stricter inherited ceilings: ${limits.address_space_bytes} bytes of per-process address space, ${limits.file_bytes} bytes per file and ${limits.cpu_seconds} CPU seconds; core dumps are disabled. These are not aggregate machine quotas.`,
    ],
  };
};

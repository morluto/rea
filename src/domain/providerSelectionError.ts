import type { JsonValue } from "./jsonValue.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";

export type ProviderSelectionFailureReason =
  | "unknown_provider"
  | "provider_unavailable"
  | "target_unsupported"
  | "ambiguous"
  | "invalid_options";

export type ProviderRejectionOrigin = "availability" | "target";

export interface ProviderSelectionRejection {
  readonly providerId: string;
  readonly origin: ProviderRejectionOrigin;
  readonly code: string;
  readonly reason: string;
  readonly remediation?: string;
  readonly diagnostics: Readonly<Record<string, JsonValue>>;
}

export interface ProviderSelectionErrorOptions extends Pick<
  AnalysisErrorOptions,
  "cause" | "diagnostics" | "partialObservation"
> {
  readonly capturedOutput?: AnalysisCapturedOutput | undefined;
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly operation?: string;
  readonly reason: ProviderSelectionFailureReason;
  readonly requestedProviderId: string;
  readonly candidateIds: readonly string[];
  readonly offeredProviderIds?: readonly string[];
  readonly rejections?: readonly ProviderSelectionRejection[];
}

export class ProviderSelectionError extends AnalysisError {
  readonly _tag = "ProviderSelectionError";
  readonly operation: string;
  readonly reason: ProviderSelectionFailureReason;
  readonly requestedProviderId: string;
  readonly candidateIds: readonly string[];
  readonly rejections: readonly ProviderSelectionRejection[];
  readonly remediationAction: string | undefined;
  readonly targetRepairAvailable: boolean;
  readonly repairsListedInAction: ReadonlySet<string>;
  override readonly userMessage: string;

  constructor(options: ProviderSelectionErrorOptions) {
    const operation = options.operation ?? "open_binary";
    super(providerSelectionDiagnostic(options), {
      capturedOutput: options.capturedOutput,
      diagnostics: options.diagnostics,
      partialObservation: options.partialObservation,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.operation = operation;
    this.reason = options.reason;
    this.requestedProviderId = options.requestedProviderId;
    this.candidateIds = [...options.candidateIds];
    this.rejections = [...(options.rejections ?? [])].map((rejection) => ({
      ...rejection,
      diagnostics: structuredClone(rejection.diagnostics),
    }));
    const offered =
      options.reason === "target_unsupported"
        ? options.offeredProviderIds
        : undefined;
    const targetRepair = targetRepairRemediation(options);
    this.targetRepairAvailable = targetRepair !== undefined;
    const setup =
      options.remediationAction === undefined && targetRepair === undefined
        ? noReadyProviderRecovery(options)
        : undefined;
    this.remediationAction =
      options.remediationAction === undefined
        ? (targetRepair ?? requestedProviderRepair(options) ?? setup?.action)
        : withTargetRecovery(options.remediationAction, offered);
    this.repairsListedInAction = new Set(setup?.providerIds);
    this.userMessage =
      options.userMessage === undefined
        ? providerSelectionUserMessage(options, this.targetRepairAvailable)
        : withTargetRecovery(options.userMessage, offered);
  }
}

const providerSelectionDiagnostic = (
  options: ProviderSelectionErrorOptions,
): string => {
  const candidates =
    options.candidateIds.length === 0
      ? "none"
      : options.candidateIds.join(", ");
  return `Analysis provider selection failed (${options.reason}) for ${options.requestedProviderId}; candidates: ${candidates}`;
};

const TARGET_REPAIR_MESSAGE =
  "No available analysis provider has confirmed support for this file as it was opened. Reopen it as remediation.action describes.";

const targetRepairRemediation = (
  options: ProviderSelectionErrorOptions,
): string | undefined =>
  options.reason === "target_unsupported"
    ? options.rejections?.find(
        ({ providerId, origin, remediation }) =>
          origin === "target" &&
          remediation !== undefined &&
          (options.requestedProviderId === "auto" ||
            providerId === options.requestedProviderId),
      )?.remediation
    : undefined;

const requestedProviderRepair = (
  options: ProviderSelectionErrorOptions,
): string | undefined =>
  options.reason === "provider_unavailable"
    ? options.rejections?.find(
        ({ providerId, origin }) =>
          providerId === options.requestedProviderId &&
          origin === "availability",
      )?.remediation
    : undefined;

const noReadyProviderRecovery = (
  options: ProviderSelectionErrorOptions,
):
  | { readonly action: string; readonly providerIds: readonly string[] }
  | undefined => {
  if (
    options.reason !== "provider_unavailable" ||
    options.requestedProviderId !== "auto"
  )
    return undefined;
  const unavailable = (options.rejections ?? []).filter(
    ({ origin }) => origin === "availability",
  );
  if (unavailable.length === 0) return undefined;
  const refusedTarget = new Set(
    (options.rejections ?? [])
      .filter(({ origin }) => origin === "target")
      .map(({ providerId }) => providerId),
  );
  const settable = unavailable.filter(
    ({ providerId, code, remediation }) =>
      code !== "unsupported_host" &&
      remediation !== undefined &&
      !refusedTarget.has(providerId),
  );
  const choices =
    settable.length === 0
      ? "No analysis provider for this target can run on this host."
      : `Providers that can run on this host: ${settable
          .map(
            ({ providerId, remediation }) =>
              `${providerId}: ${remediation ?? ""}`,
          )
          .join(
            " ",
          )} Ask the person which one, if any, they want set up. If they agree, set it up, rerun \`rea setup\` so the client registration records its location, restart the client, and retry.`;
  return {
    action: `${choices} ${WITHOUT_PROVIDER}`,
    providerIds: settable.map(({ providerId }) => providerId),
  };
};

const WITHOUT_PROVIDER =
  "Without a provider, open_binary and inspect_artifact still identify the file and inspect packaged applications (Electron, .NET, Python, Bun, Deno).";

const providerAvailabilityOnly = (
  rejections: readonly ProviderSelectionRejection[] | undefined,
): boolean =>
  rejections !== undefined &&
  rejections.length > 0 &&
  rejections.every(({ origin }) => origin === "availability");

const providerSelectionUserMessage = (
  options: ProviderSelectionErrorOptions,
  targetRepairAvailable: boolean,
): string => {
  switch (options.reason) {
    case "ambiguous":
      return "Multiple analysis providers support this target. Choose one with provider_id, --provider, or REA_ANALYSIS_PROVIDER.";
    case "unknown_provider":
      return `The requested analysis provider is unknown. Choose one of: ${options.candidateIds.join(", ") || "no configured providers"}.`;
    case "provider_unavailable":
      if (!providerAvailabilityOnly(options.rejections))
        return "The selected analysis provider is unavailable. Review the reported local diagnostics or run `rea doctor`, then retry.";
      return options.requestedProviderId === "auto"
        ? "No analysis tool that can open this file is set up on this computer yet."
        : "Provider selection failed local readiness checks. No target-support refusal was reported. Review the local provider diagnostics or run `rea doctor`, then retry.";
    case "target_unsupported":
      return targetRepairAvailable && !options.offeredProviderIds?.length
        ? TARGET_REPAIR_MESSAGE
        : withTargetRecovery(
            "The selected analysis provider does not support this target.",
            options.offeredProviderIds ?? [],
          );
    case "invalid_options":
      return "The analysis provider selection or open options are invalid. Correct them and try again.";
  }
};

const withTargetRecovery = (
  text: string,
  offeredProviderIds: readonly string[] | undefined,
): string => {
  if (offeredProviderIds === undefined) return text;
  const nextStep =
    offeredProviderIds.length > 0
      ? `Choose another provider (${offeredProviderIds.join(", ")}) or open a supported extracted binary.`
      : "No other available provider has confirmed support for it. Open a supported extracted binary.";
  return `${text} ${nextStep}`;
};

import type { JsonValue } from "./jsonValue.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";

/** Stable failure classes for target-bound deep-provider selection. */
export type ProviderSelectionFailureReason =
  | "unknown_provider"
  | "provider_unavailable"
  | "target_unsupported"
  | "ambiguous"
  | "invalid_options";

/** Which observation produced a rejection; availability says nothing about the target. */
export type ProviderRejectionOrigin = "availability" | "target";

/** One actionable candidate rejection retained in caller diagnostics. */
export interface ProviderSelectionRejection {
  readonly providerId: string;
  readonly origin: ProviderRejectionOrigin;
  readonly code: string;
  readonly reason: string;
  /** The readiness owner's repair; target-support refusals carry none. */
  readonly remediation?: string;
  readonly diagnostics: Readonly<Record<string, JsonValue>>;
}

/** Complete typed context for one failed deep-provider selection. */
export interface ProviderSelectionErrorOptions extends Pick<
  AnalysisErrorOptions,
  "cause" | "diagnostics" | "partialObservation"
> {
  readonly capturedOutput?: AnalysisCapturedOutput | undefined;
  readonly userMessage?: string;
  /** Recovery known to the provider that refused the target, when it has one. */
  readonly remediationAction?: string;
  readonly operation?: string;
  readonly reason: ProviderSelectionFailureReason;
  readonly requestedProviderId: string;
  readonly candidateIds: readonly string[];
  readonly rejections?: readonly ProviderSelectionRejection[];
}

/** No configured provider can satisfy a requested operation or target binding. */
export class ProviderSelectionError extends AnalysisError {
  readonly _tag = "ProviderSelectionError";
  readonly operation: string;
  readonly reason: ProviderSelectionFailureReason;
  readonly requestedProviderId: string;
  readonly candidateIds: readonly string[];
  readonly rejections: readonly ProviderSelectionRejection[];
  readonly remediationAction: string | undefined;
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
    this.remediationAction =
      options.remediationAction ??
      requestedProviderRepair(options) ??
      noReadyProviderRecovery(options);
    this.userMessage =
      options.userMessage ?? providerSelectionUserMessage(options);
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

/**
 * A concrete selection refused by its provider's readiness is repaired by
 * that provider's own instruction, not by generic selection advice.
 */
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

/**
 * With no provider requested and none ready, the next step is one of the
 * providers this host can run, set up with the person's agreement. Providers
 * that cannot run on this host are not offered.
 */
const noReadyProviderRecovery = (
  options: ProviderSelectionErrorOptions,
): string | undefined => {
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
  return `${choices} ${WITHOUT_PROVIDER}`;
};

/** What static inspection still offers when no deep provider is ready. */
const WITHOUT_PROVIDER =
  "Without a provider, open_binary and inspect_artifact still identify the file and inspect packaged applications (Electron, .NET, Python, Bun, Deno).";

/** True when every recorded rejection describes availability, not target support. */
const providerAvailabilityOnly = (
  rejections: readonly ProviderSelectionRejection[] | undefined,
): boolean =>
  rejections !== undefined &&
  rejections.length > 0 &&
  rejections.every(({ origin }) => origin === "availability");

const providerSelectionUserMessage = (
  options: ProviderSelectionErrorOptions,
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
      return unsupportedTargetRecovery(options);
    case "invalid_options":
      return "The analysis provider selection or open options are invalid. Correct them and try again.";
  }
};

/** Name another supporting provider only when one remains among the candidates. */
const unsupportedTargetRecovery = (
  options: ProviderSelectionErrorOptions,
): string => {
  const targetRejected = new Set(
    (options.rejections ?? [])
      .filter(({ origin }) => origin === "target")
      .map(({ providerId }) => providerId),
  );
  const alternatives = options.candidateIds.filter(
    (providerId) =>
      providerId !== options.requestedProviderId &&
      !targetRejected.has(providerId),
  );
  if (alternatives.length > 0)
    return `The selected analysis provider does not support this target. Choose another provider (${alternatives.join(", ")}) or open a supported extracted binary.`;
  return "The selected analysis provider does not support this target. No other configured provider supports it either; open a supported extracted binary.";
};

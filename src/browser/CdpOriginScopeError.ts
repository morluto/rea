import { sanitizeBrowserUrl } from "../domain/browserObservation.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";

export const formatObservedScopeUrl = (rawUrl: string): string => {
  const sanitized = sanitizeBrowserUrl(rawUrl);
  if (sanitized.origin === null) return sanitized.url;
  const parsed = new URL(sanitized.url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return sanitized.url;
  return `${parsed.origin}${parsed.pathname}`;
};

/** Use only after a CDP document is known to be outside its HTTP(S) scope. */
export const cdpOriginScopeRefusal = (
  operation: BrowserObservationOperation,
  options?: {
    readonly cause?: unknown;
    readonly detail?: string;
    readonly observedUrl?: string | undefined;
    readonly unreachableUrl?: string | undefined;
  },
): BrowserObservationError => {
  const observed =
    options?.observedUrl !== undefined
      ? ` Observed document: ${formatObservedScopeUrl(options.observedUrl)}.`
      : "";
  const unreachable =
    options?.unreachableUrl !== undefined
      ? ` Unreachable URL: ${formatObservedScopeUrl(options.unreachableUrl)}.`
      : "";
  return new BrowserObservationError(operation, "target_not_allowed", {
    ...options,
    detail:
      options?.detail ??
      `The current document is outside the permitted HTTP(S) origin scope.${observed}${unreachable}`,
    remediationAction:
      "Select a document within allowed_origins, or explicitly adjust allowed_origins if that document is intended, then retry.",
  });
};

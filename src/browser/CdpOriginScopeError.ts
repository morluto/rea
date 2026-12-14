import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";

const describeScopeUrl = (
  rawUrl: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): string | undefined => {
  if (rawUrl === undefined) return undefined;
  const parsed = URL.parse(rawUrl);
  if (parsed === null) return "unrecognized URL";
  switch (parsed.protocol) {
    case "http:":
    case "https:":
      return allowedOrigins.has(parsed.origin)
        ? parsed.origin
        : "HTTP(S) origin outside allowed_origins";
    case "chrome-error:":
      return "Chrome navigation error";
    case "about:":
    case "blob:":
    case "data:":
    case "file:":
      return `${parsed.protocol} document`;
    default:
      return "unsupported URL scheme";
  }
};

export interface CdpScopeRefusalFrame {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly observedUrl: string | undefined;
  readonly unreachableUrl?: string | undefined;
}

/** Report a scope refusal without quoting URLs from outside the caller's scope. */
export const cdpOriginScopeRefusal = (
  operation: BrowserObservationOperation,
  options?: {
    readonly cause?: unknown;
    readonly detail?: string;
    readonly frame?: CdpScopeRefusalFrame | undefined;
  },
): BrowserObservationError => {
  const frame = options?.frame;
  const observed =
    frame === undefined
      ? undefined
      : describeScopeUrl(frame.observedUrl, frame.allowedOrigins);
  const unreachable =
    frame === undefined
      ? undefined
      : describeScopeUrl(frame.unreachableUrl, frame.allowedOrigins);
  return new BrowserObservationError(operation, "target_not_allowed", {
    cause: options?.cause,
    detail:
      options?.detail ??
      [
        "The current document is outside the permitted HTTP(S) origin scope.",
        observed === undefined ? undefined : `Observed document: ${observed}.`,
        unreachable === undefined
          ? undefined
          : `Failed navigation: ${unreachable}.`,
      ]
        .filter((part) => part !== undefined)
        .join(" "),
    remediationAction:
      "Select a document within allowed_origins, or explicitly adjust allowed_origins if that document is intended, then retry.",
  });
};

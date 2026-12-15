import { selectCdpDiscoveryTarget } from "./CdpDiscoveryTargets.js";
import { sanitizeBrowserUrl } from "../domain/browserObservation.js";
import { fileScopeKey, fileUrlScopeKey } from "./CdpFileScope.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import type { CdpEndpointDiscovery, CdpEndpointTarget } from "./CdpEndpoint.js";

/** Select one page target and derive its origin scope before opening a CDP session. */
export const authorizeCdpTarget = (
  discovery: CdpEndpointDiscovery,
  input: {
    readonly target_id: string;
    readonly allowed_origins: readonly string[];
    readonly allowed_file_paths?: readonly string[];
  },
  operation: BrowserObservationOperation,
): {
  readonly target: CdpEndpointTarget;
  readonly allowedOrigins: ReadonlySet<string>;
} => {
  const target = selectCdpDiscoveryTarget(
    discovery.targets,
    input.target_id,
    operation,
    discovery.ambiguousTargetIds,
  );
  if (target === undefined)
    throw new BrowserObservationError(operation, "target_not_found", {
      detail: `Target ${input.target_id} was not found at the selected endpoint.`,
      remediationAction:
        "Refresh target discovery for that endpoint and retry with a returned target ID.",
    });
  const origin = sanitizeBrowserUrl(target.url).origin;
  const fileKeys = (input.allowed_file_paths ?? []).map(fileScopeKey);
  const fileKey = origin === null ? fileUrlScopeKey(target.url) : undefined;
  const allowedFile = fileKey !== undefined && fileKeys.includes(fileKey);
  if (
    target.type !== "page" ||
    (origin === null && !allowedFile) ||
    (origin !== null &&
      input.allowed_origins.length > 0 &&
      !input.allowed_origins.includes(origin))
  )
    throw new BrowserObservationError(operation, "target_not_allowed", {
      detail:
        fileKeys.length > 0
          ? `Target ${input.target_id} must be an HTTP(S) page in the selected origin scope or a file: page at an allowed path.`
          : `Target ${input.target_id} must be an HTTP(S) page in the selected origin scope.`,
    });
  // Allowed files share the origin set as path-bearing scope keys.
  const origins =
    input.allowed_origins.length > 0
      ? input.allowed_origins
      : origin === null
        ? []
        : [origin];
  return { target, allowedOrigins: new Set([...origins, ...fileKeys]) };
};

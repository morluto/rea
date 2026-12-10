import { isAbsolute, normalize } from "node:path";
import { z } from "zod";
import { declaredCheckedPattern } from "./schemaConstraints.js";

import {
  browserDiscoveryTimeoutSchema,
  webRuntimeCommandTimeoutSchema,
} from "./browserDeadline.js";
import { urlDeclaresQueryOrFragment } from "./urlComponents.js";
import {
  parseRecordedTransportUrl,
  parseUrlQueryParameterNames,
  stripRecordedTransportUrlUserInfo,
} from "./recordedTransportUrl.js";
import {
  unknownTarget,
  type UnknownTargetIdentity,
  type UrlTargetIdentity,
} from "./targetIdentity.js";

export const browserResponseStatusSchema = z.int().min(100).max(999);

const parseExactOrigin = (value: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname.includes("*") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    urlDeclaresQueryOrFragment(url)
  )
    return undefined;
  return url.origin;
};

export const browserOriginSchema = z
  .string()
  .min(1)
  .transform((value, context) => {
    const origin = parseExactOrigin(value);
    if (origin === undefined) {
      context.addIssue({
        code: "custom",
        message: "Expected one exact HTTP(S) origin without a path or wildcard",
      });
      return z.NEVER;
    }
    return origin;
  });

/** Already-normalized HTTP(S) origin retained in provider output. */
export const recordedBrowserOriginSchema = z
  .string()
  .superRefine((value, context) => {
    const parsed = browserOriginSchema.safeParse(value);
    if (parsed.success && parsed.data === value) return;
    context.addIssue({
      code: "custom",
      message: "Expected one canonical HTTP(S) origin",
    });
  });

export const isLiteralLoopbackHostname = (hostname: string): boolean =>
  hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";

const INSPECTOR_ENDPOINT_MESSAGE =
  "Inspector endpoint must be an explicit-port HTTP URL on 127.0.0.1 or ::1";
const BROWSER_SOCKET_PATH = "/devtools/browser/";
const BROWSER_OBSERVATION_ENDPOINT_MESSAGE =
  "CDP endpoint must be a literal loopback URL: http://127.0.0.1:PORT, or ws://127.0.0.1:PORT/devtools/browser/ID";
const REDACTED_BROWSER_SOCKET_PATH = `${BROWSER_SOCKET_PATH}[REDACTED]`;

const EXPLICIT_PORT_ENDPOINT_PATTERN =
  /^[A-Za-z][A-Za-z0-9+.\x2d]*:\x2f\x2f[^\x2f?#\x5c]*:([0-9]+)(?:[\x2f?#\x5c]|$)/u;

const explicitEndpointAuthority = (
  value: string,
  url: URL,
): string | undefined => {
  const port = EXPLICIT_PORT_ENDPOINT_PATTERN.exec(value)?.[1];
  return port === undefined
    ? undefined
    : `${url.protocol}//${url.hostname}:${String(Number(port))}`;
};

const httpDiscoveryOrigin = (value: string, url: URL): string | undefined =>
  url.protocol === "http:" &&
  isLiteralLoopbackHostname(url.hostname) &&
  url.username === "" &&
  url.password === "" &&
  url.pathname === "/" &&
  !urlDeclaresQueryOrFragment(url)
    ? explicitEndpointAuthority(value, url)
    : undefined;

const browserSocketAuthority = (
  value: string,
  url: URL,
): string | undefined => {
  const id = url.pathname.slice(BROWSER_SOCKET_PATH.length);
  return url.protocol === "ws:" &&
    isLiteralLoopbackHostname(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    !urlDeclaresQueryOrFragment(url) &&
    url.pathname.startsWith(BROWSER_SOCKET_PATH) &&
    id.length > 0 &&
    !id.includes("/")
    ? explicitEndpointAuthority(value, url)
    : undefined;
};

export const inspectorEndpointSchema = declaredCheckedPattern(
  z.string().min(1),
  EXPLICIT_PORT_ENDPOINT_PATTERN,
).transform((value, context) => {
  const url = URL.parse(value);
  const origin = url === null ? undefined : httpDiscoveryOrigin(value, url);
  if (origin !== undefined) return origin;
  context.addIssue({
    code: "custom",
    message: INSPECTOR_ENDPOINT_MESSAGE,
  });
  return z.NEVER;
});

export interface BrowserObservationEndpoint {
  readonly transport: "http_discovery" | "browser_websocket";
  readonly url: string;
  readonly recorded: string;
}

export const browserTargetIdSchema = z
  .string()
  .min(1)
  .describe(
    "Exact CDP target identifier selected from the endpoint's target listing.",
  );

export const browserObservationEndpointSchema = declaredCheckedPattern(
  z.string().min(1),
  EXPLICIT_PORT_ENDPOINT_PATTERN,
)
  .describe(
    "Literal loopback CDP endpoint: http://127.0.0.1:PORT, or ws://127.0.0.1:PORT/devtools/browser/ID.",
  )
  .transform((value, context): BrowserObservationEndpoint => {
    const url = URL.parse(value);
    if (url === null) {
      context.addIssue({
        code: "custom",
        message: BROWSER_OBSERVATION_ENDPOINT_MESSAGE,
      });
      return z.NEVER;
    }
    const origin = httpDiscoveryOrigin(value, url);
    if (origin !== undefined)
      return { transport: "http_discovery", url: origin, recorded: origin };
    const authority = browserSocketAuthority(value, url);
    if (authority !== undefined)
      return {
        transport: "browser_websocket",
        url: `${authority}${url.pathname}`,
        recorded: `${authority}${REDACTED_BROWSER_SOCKET_PATH}`,
      };
    context.addIssue({
      code: "custom",
      message:
        url.protocol === "ws:"
          ? "CDP browser WebSocket must be ws://127.0.0.1:PORT/devtools/browser/ID or ws://[::1]:PORT/devtools/browser/ID"
          : BROWSER_OBSERVATION_ENDPOINT_MESSAGE,
    });
    return z.NEVER;
  });

export const recordedBrowserObservationEndpointSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        (httpDiscoveryOrigin(value, url) !== undefined ||
          (browserSocketAuthority(value, url) !== undefined &&
            url.pathname === REDACTED_BROWSER_SOCKET_PATH))
      );
    },
    {
      message:
        "Recorded CDP endpoint must be a loopback HTTP origin or a redacted browser WebSocket URL",
    },
  );

export const browserAllowedOriginsSchema = z
  .array(browserOriginSchema)
  .transform((origins) => Array.from(new Set(origins)).sort())
  .default([]);

export const FILE_PAGE_ORIGIN = "file://";

export const browserAllowedFilePathsSchema = z
  .array(
    z
      .string()
      .min(1)
      .refine((path) => isAbsolute(path) && normalize(path) === path, {
        message: "Expected an absolute, normalized local file path",
      }),
  )
  .transform((paths) => Array.from(new Set(paths)).sort())
  .default([])
  .describe(
    "Exact local file paths whose file: pages may be listed and captured. Off when empty.",
  );

const browserInput = {
  cdp_endpoint: browserObservationEndpointSchema,
  allowed_origins: browserAllowedOriginsSchema,
  discovery_timeout_ms: browserDiscoveryTimeoutSchema,
};

export const listBrowserTargetsInputSchema = z.strictObject({
  ...browserInput,
  allowed_file_paths: browserAllowedFilePathsSchema,
});

export const browserWorkerTargetIdsSchema = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Explicit worker targets to observe within allowed origins, including shared workers whose page ownership is unknown",
  );

const inspectWebPageInputFacts = {
  ...browserInput,
  target_id: browserTargetIdSchema,
  worker_target_ids: browserWorkerTargetIdsSchema,
  command_timeout_ms: webRuntimeCommandTimeoutSchema,
  observation_ms: z.int().min(0).default(500),
  include_accessibility_text: z.boolean().default(false),
  include_console_text: z.boolean().default(false),
  include_json_body_shapes: z.boolean().default(false),
  include_websocket_shapes: z.boolean().default(false),
  include_storage_keys: z.boolean().default(false),
  include_storage_fingerprints: z
    .boolean()
    .default(false)
    .describe(
      "Include content-derived storage fingerprints, including reads of cached response bodies; requires include_storage_keys=true.",
    ),
  include_cache_storage_entries: z
    .boolean()
    .default(false)
    .describe(
      "Include Cache Storage entry metadata; requires include_storage_keys=true. Does not read cached response bodies unless include_storage_fingerprints=true is independently selected.",
    ),
} as const;

export const inspectWebPageShapeSchema = z.strictObject({
  ...inspectWebPageInputFacts,
  include_script_sources: z.boolean().default(false),
});

export const inspectWebPageWithSourceShapeSchema = z.strictObject({
  ...inspectWebPageInputFacts,
  include_script_sources: z.literal(true).default(true),
});

type InspectWebPageShape = z.output<typeof inspectWebPageShapeSchema>;

type StorageCaptureOptions = Pick<
  InspectWebPageShape,
  "include_storage_keys" | "include_storage_fingerprints"
> & { include_cache_storage_entries?: boolean };

export const refineStorageCaptureOptions = (
  input: StorageCaptureOptions,
  context: z.RefinementCtx,
): void => {
  if (input.include_storage_fingerprints && !input.include_storage_keys)
    context.addIssue({
      code: "custom",
      path: ["include_storage_fingerprints"],
      message: "Storage fingerprints require storage key capture",
    });
  if (
    input.include_cache_storage_entries === true &&
    !input.include_storage_keys
  )
    context.addIssue({
      code: "custom",
      path: ["include_cache_storage_entries"],
      message: "Cache Storage entries require storage key capture",
    });
};

export const refineInspectWebPageInput = (
  input: InspectWebPageShape,
  context: z.RefinementCtx,
): void => refineStorageCaptureOptions(input, context);

export const inspectWebPageWithSourceInputSchema =
  inspectWebPageWithSourceShapeSchema
    .omit({ worker_target_ids: true })
    .superRefine(refineInspectWebPageInput);

export const inspectWebPageInputSchema = inspectWebPageShapeSchema.superRefine(
  refineInspectWebPageInput,
);

export type ListBrowserTargetsInput = z.infer<
  typeof listBrowserTargetsInputSchema
>;
export type InspectWebPageInput = z.infer<typeof inspectWebPageInputSchema>;

export const INLINE_SOURCE_MAP_DECLARATION = "data:";

export const sanitizedBrowserUrlSchema = z.object({
  url: z.string(),
  origin: z.string().nullable(),
  query_parameter_names: z.array(z.string()),
  redacted: z.boolean(),
});
export type SanitizedBrowserUrl = z.infer<typeof sanitizedBrowserUrlSchema>;

export type BrowserUrlObservation =
  | { readonly kind: "malformed"; readonly source: string }
  | {
      readonly kind: "parsed";
      readonly source: string;
      readonly protocol: string;
      readonly sanitized: SanitizedBrowserUrl;
    };

export const observeBrowserUrl = (value: string): BrowserUrlObservation => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (cause: unknown) {
    void cause;
    return { kind: "malformed", source: value };
  }
  const hadCredentials = parsed.username !== "" || parsed.password !== "";
  return {
    kind: "parsed",
    source: value,
    protocol: parsed.protocol,
    sanitized: {
      url: hadCredentials ? removeUrlUserInfo(value, parsed) : value,
      origin: parsed.origin === "null" ? null : parsed.origin,
      query_parameter_names: [...parseUrlQueryParameterNames(parsed.search)],
      redacted: hadCredentials,
    },
  };
};

export const sanitizeBrowserUrl = (value: string): SanitizedBrowserUrl => {
  const observation = observeBrowserUrl(value);
  return observation.kind === "parsed"
    ? observation.sanitized
    : {
        url: observation.source,
        origin: null,
        query_parameter_names: [],
        redacted: false,
      };
};

const removeUrlUserInfo = (value: string, parsed: URL): string => {
  const { credentials } = parseRecordedTransportUrl(value);
  return credentials === null || credentials === "ambiguous"
    ? credentialFreeHref(parsed)
    : `${value.slice(0, credentials.start)}${value.slice(credentials.end)}`;
};

const credentialFreeHref = (parsed: URL): string => {
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
};

export const browserUrlTargetIdentity = (
  value: string,
): UrlTargetIdentity | UnknownTargetIdentity => {
  const observation = observeBrowserUrl(value);
  return observation.kind === "parsed"
    ? {
        kind: "url",
        url: observation.sanitized.url,
        origin: observation.sanitized.origin,
      }
    : unknownTarget("not-observed");
};

export const REDACTED_ENDPOINT_VALUE = "[redacted endpoint]";

export const sanitizeEndpointCandidate = (
  value: string,
  credentialBaseUrl?: string,
): string | null => {
  const stripped = stripRecordedTransportUrlUserInfo(value, credentialBaseUrl);
  if (stripped !== null) return stripped;
  const absolute = URL.parse(value);
  return absolute === null ? null : credentialFreeHref(absolute);
};

export const removeTransportCredentials = (text: string): string =>
  sanitizeEndpointCandidate(text) ?? REDACTED_ENDPOINT_VALUE;

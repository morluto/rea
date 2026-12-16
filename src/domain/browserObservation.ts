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
} from "./recordedTransportUrl.js";
import {
  unknownTarget,
  type UnknownTargetIdentity,
  type UrlTargetIdentity,
} from "./targetIdentity.js";

/** Retain observed three-digit statuses, including nonstandard values above 599. */
export const browserResponseStatusSchema = z.int().min(100).max(999);

const parseExactOrigin = (value: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause: unknown) {
    // Invalid input is represented by the undefined return.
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

/** Exact normalized HTTP(S) authority used for browser observation scope. */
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

/** URL rules no schema keyword carries, so the refusals and guidance state the same text. */
export const BROWSER_PAGE_URL_ABSOLUTE_RULE =
  "Browser page url must be an absolute HTTP(S) URL, such as https://app.example.test/";
export const BROWSER_PAGE_URL_CREDENTIALS_RULE =
  "Browser page url must use HTTP(S) and omit credentials";

/** One absolute HTTP(S) page URL without credentials, normalized by URL. */
export const browserPageUrlSchema = z
  .string()
  .min(1)
  .transform((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch (cause: unknown) {
      // Invalid input is reported through the zod issue.
      void cause;
      context.addIssue({
        code: "custom",
        message: BROWSER_PAGE_URL_ABSOLUTE_RULE,
      });
      return z.NEVER;
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== ""
    ) {
      context.addIssue({
        code: "custom",
        message: BROWSER_PAGE_URL_CREDENTIALS_RULE,
      });
      return z.NEVER;
    }
    return url.toString();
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

/** Recognize the URL API's bracketed IPv6 form and normalized bare literals. */
export const isLiteralLoopbackHostname = (hostname: string): boolean =>
  hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";

const HTTP_ENDPOINT_MESSAGE =
  "CDP endpoint must be an explicit-port HTTP URL on 127.0.0.1 or ::1; ws://127.0.0.1:PORT/devtools/browser/ID is accepted by inspect_web_page, Electron and other observation tools, not by capture_browser_scenario connect mode";
const INSPECTOR_ENDPOINT_MESSAGE =
  "Inspector endpoint must be an explicit-port HTTP URL on 127.0.0.1 or ::1";
const BROWSER_SOCKET_PATH = "/devtools/browser/";
/** The refusal names both accepted endpoint forms; the value is not echoed. */
const BROWSER_OBSERVATION_ENDPOINT_MESSAGE =
  "CDP endpoint must be a literal loopback URL: http://127.0.0.1:PORT, or ws://127.0.0.1:PORT/devtools/browser/ID";
const REDACTED_BROWSER_SOCKET_PATH = `${BROWSER_SOCKET_PATH}[REDACTED]`;

/**
 * The raw text of every accepted endpoint: a scheme, `//` and an authority
 * ending in an explicit port. Read before URL parsing, which erases a default
 * port. The endpoint schemas declare it as their pattern, so a client sees
 * the shape; loopback and path rules stay in the transform.
 */
const EXPLICIT_PORT_ENDPOINT_PATTERN =
  /^[A-Za-z][A-Za-z0-9+.\x2d]*:\x2f\x2f[^\x2f?#\x5c]*:([0-9]+)(?:[\x2f?#\x5c]|$)/u;

/** Retain an explicit default port, which URL.port and URL.origin erase. */
const explicitEndpointAuthority = (
  value: string,
  url: URL,
): string | undefined => {
  const port = EXPLICIT_PORT_ENDPOINT_PATTERN.exec(value)?.[1];
  return port === undefined
    ? undefined
    : `${url.protocol}//${url.hostname}:${String(Number(port))}`;
};

/** Normalized explicit-port origin of a loopback CDP HTTP discovery endpoint. */
const httpDiscoveryOrigin = (value: string, url: URL): string | undefined =>
  url.protocol === "http:" &&
  isLiteralLoopbackHostname(url.hostname) &&
  url.username === "" &&
  url.password === "" &&
  url.pathname === "/" &&
  !urlDeclaresQueryOrFragment(url)
    ? explicitEndpointAuthority(value, url)
    : undefined;

/** Scheme and authority of an accepted loopback CDP browser WebSocket. */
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

const httpLoopbackEndpointSchema = (message: string) =>
  declaredCheckedPattern(
    z.string().min(1),
    EXPLICIT_PORT_ENDPOINT_PATTERN,
  ).transform((value, context) => {
    const url = URL.parse(value);
    const origin = url === null ? undefined : httpDiscoveryOrigin(value, url);
    if (origin !== undefined) return origin;
    context.addIssue({
      code: "custom",
      // The rule names the one accepted form, whether or not the value parsed.
      message,
    });
    return z.NEVER;
  });

/** Loopback-only HTTP endpoint accepted for a user-owned CDP browser. */
export const browserEndpointSchema = httpLoopbackEndpointSchema(
  HTTP_ENDPOINT_MESSAGE,
);

/** Loopback-only HTTP discovery endpoint of a Node.js inspector. */
export const inspectorEndpointSchema = httpLoopbackEndpointSchema(
  INSPECTOR_ENDPOINT_MESSAGE,
);

/**
 * Caller-selected endpoint for passive browser observation. A browser socket
 * skips HTTP discovery; its identifier gates access, so `recorded` omits it.
 */
export interface BrowserObservationEndpoint {
  readonly transport: "http_discovery" | "browser_websocket";
  readonly url: string;
  readonly recorded: string;
}

/** Loopback CDP HTTP discovery origin or browser WebSocket URL. */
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

/** Evidence form of a passive browser endpoint, with any socket identifier redacted. */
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

/** The origin reported for a `file:` page the caller allowed by path. */
export const FILE_PAGE_ORIGIN = "file://";

/**
 * Exact local files whose `file:` pages a caller allows, by absolute path as
 * the page URL names it. Empty allows none.
 */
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

/**
 * Public input for complete discovery, optionally filtered by exact origin.
 * Discovery uses discovery_timeout_ms (default 10000 ms) without running a
 * post-discovery target command, so this operation accepts no command_timeout_ms.
 */
export const listBrowserTargetsInputSchema = z.strictObject({
  ...browserInput,
  allowed_file_paths: browserAllowedFilePathsSchema,
});

const inspectWebPageInputFacts = {
  ...browserInput,
  target_id: z.string().min(1),
  command_timeout_ms: webRuntimeCommandTimeoutSchema,
  observation_ms: z.int().min(0).default(500),
  include_accessibility_text: z.boolean().default(false),
  include_console_text: z.boolean().default(false),
  include_json_body_shapes: z.boolean().default(false),
  include_websocket_shapes: z.boolean().default(false),
  include_storage_keys: z.boolean().default(false),
  include_storage_fingerprints: z.boolean().default(false),
} as const;

export const inspectWebPageShapeSchema = z.strictObject({
  ...inspectWebPageInputFacts,
  include_script_sources: z.boolean().default(false),
});

const inspectWebPageWithSourceShapeSchema = z.strictObject({
  ...inspectWebPageInputFacts,
  include_script_sources: z.literal(true).default(true),
});

type InspectWebPageShape = z.output<typeof inspectWebPageShapeSchema>;

export const refineInspectWebPageInput = (
  input: InspectWebPageShape,
  context: z.RefinementCtx,
): void => {
  if (input.include_storage_fingerprints && !input.include_storage_keys)
    context.addIssue({
      code: "custom",
      path: ["include_storage_fingerprints"],
      message: "Storage fingerprints require storage key capture",
    });
};

/** Caller schema for source-capturing inspection and bundle analysis. */
export const inspectWebPageWithSourceInputSchema =
  inspectWebPageWithSourceShapeSchema.superRefine(refineInspectWebPageInput);

/** Caller-visible schema for one passive inspection. */
export const inspectWebPageInputSchema = inspectWebPageShapeSchema.superRefine(
  refineInspectWebPageInput,
);

export type ListBrowserTargetsInput = z.infer<
  typeof listBrowserTargetsInputSchema
>;
export type InspectWebPageInput = z.infer<typeof inspectWebPageInputSchema>;

export const sanitizedBrowserUrlSchema = z.object({
  url: z.string(),
  origin: z.string().nullable(),
  query_parameter_names: z.array(z.string()),
  redacted: z.boolean(),
});
export type SanitizedBrowserUrl = z.infer<typeof sanitizedBrowserUrlSchema>;

/** Parsed URL syntax and sanitized transport data share one interpretation. */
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

/** Preserve local URL data while removing only URL userinfo credentials. */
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

/**
 * The target identity of the live document URL a browser provider reported:
 * the URL without userinfo, and its origin. A value that is not a URL, such
 * as the placeholder for a document outside the selected origins, does not
 * identify the document.
 */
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

/** A safe display value when the recorded endpoint cannot be recovered exactly. */
export const REDACTED_ENDPOINT_VALUE = "[redacted endpoint]";

/** Redact only transport userinfo. Null means a safe exact spelling is unknown. */
export const sanitizeEndpointCandidate = (value: string): string | null => {
  if (!value.includes("@")) return value;
  const { credentials } = parseRecordedTransportUrl(value);
  if (credentials === null) return value;
  if (credentials !== "ambiguous")
    return value.slice(0, credentials.start) + value.slice(credentials.end);
  const absolute = URL.parse(value);
  return absolute === null ? null : credentialFreeHref(absolute);
};

/** Keep a partial expression's literal safe even if its URL is unresolved. */
export const removeTransportCredentials = (text: string): string =>
  sanitizeEndpointCandidate(text) ?? REDACTED_ENDPOINT_VALUE;

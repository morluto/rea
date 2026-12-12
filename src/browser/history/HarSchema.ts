import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Ajv, type ValidateFunction } from "ajv";
import { z } from "zod";
import { CaptureFormatError } from "./CaptureFormatError.js";
import { captureObject } from "./CaptureRedaction.js";

const REQUIRED_TIMING_FIELDS = ["send", "wait", "receive"] as const;

const durationSchema = { type: "number", minimum: 0 };
const optionalDurationSchema = {
  anyOf: [durationSchema, { const: -1 }],
};

// har-schema@2.0.0 omits object types and uses the unknown `min` keyword
// on duration fields. Own the corrections from HAR 1.2 without changing
// producer data or mutating the installed schemas.
const timingsSchema = {
  $id: "timings.json#",
  $schema: "http://json-schema.org/draft-06/schema#",
  type: "object",
  required: ["send", "wait", "receive"],
  properties: {
    send: durationSchema,
    wait: durationSchema,
    receive: durationSchema,
    blocked: optionalDurationSchema,
    dns: optionalDurationSchema,
    connect: optionalDurationSchema,
    ssl: optionalDurationSchema,
    comment: { type: "string" },
  },
};

interface HarProducerProfile {
  readonly name: string;
  readonly version: string;
  readonly label?: string;
  readonly bracketedIpv6?: true;
  readonly emptyServerAddress?: true;
  readonly unavailableFailedRequestTimings?: true;
  readonly nullPostDataText?: true;
}

// Match exact observed profiles. Chromium DevTools declares WebInspector with
// the frozen AppleWebKit version from its user agent.
const HAR_PRODUCER_PROFILES: readonly HarProducerProfile[] = [
  {
    name: "Playwright",
    version: "1.58.2",
    bracketedIpv6: true,
  },
  {
    name: "Playwright",
    version: "1.64.1",
    bracketedIpv6: true,
    unavailableFailedRequestTimings: true,
  },
  {
    name: "Playwright",
    version: "1.65.1",
    bracketedIpv6: true,
    unavailableFailedRequestTimings: true,
  },
  {
    name: "WebInspector",
    version: "537.36",
    label: "Chromium DevTools (WebInspector 537.36)",
    bracketedIpv6: true,
    emptyServerAddress: true,
  },
  {
    name: "Firefox",
    version: "135.0",
    label: "Firefox DevTools (135.0)",
    bracketedIpv6: true,
  },
  {
    name: "Firefox",
    version: "136.0",
    label: "Firefox DevTools (136.0)",
    bracketedIpv6: true,
  },
  { name: "mitmproxy", version: "12.2.3", nullPostDataText: true },
  { name: "mitmproxy", version: "12.3.1", nullPostDataText: true },
];

/** Validation changes tied to observed spelling and the declared producer. */
interface HarEntryAdaptation {
  readonly producer: string;
  readonly entries: readonly number[];
}

interface HarProducerAdaptations {
  readonly bracketedIpv6: HarEntryAdaptation | null;
  readonly emptyServerAddress: HarEntryAdaptation | null;
  readonly failedRequests: HarEntryAdaptation | null;
}

let compiledHarValidator: ValidateFunction | undefined;

const compileHarValidator = (): ValidateFunction => {
  const require = createRequire(import.meta.url);
  const schemas = z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .parse(require("har-schema"));
  const ajv = new Ajv({ strict: false, allErrors: false, ownProperties: true });
  ajv.addMetaSchema(require("ajv/dist/refs/json-schema-draft-06.json"));
  const plugin: unknown = require("ajv-formats");
  if (typeof plugin !== "function")
    throw new Error("Pinned AJV formats plugin is unavailable");
  plugin(ajv);
  ajv.addFormat(HAR_REQUEST_URL_FORMAT, harRequestUrlValidator(plugin));
  const propertiesSchema = z.record(z.string(), z.unknown());
  const correctedSchemas: Record<string, Record<string, unknown>> = {
    timings: timingsSchema,
    cache: { ...schemas.cache, type: "object" },
    request: {
      ...schemas.request,
      properties: {
        ...propertiesSchema.parse(schemas.request?.properties),
        url: { type: "string", format: HAR_REQUEST_URL_FORMAT },
      },
    },
    entry: {
      ...schemas.entry,
      properties: {
        ...propertiesSchema.parse(schemas.entry?.properties),
        time: durationSchema,
      },
    },
    pageTimings: {
      ...schemas.pageTimings,
      properties: {
        ...propertiesSchema.parse(schemas.pageTimings?.properties),
        onContentLoad: optionalDurationSchema,
        onLoad: optionalDurationSchema,
      },
    },
  };
  for (const [name, schema] of Object.entries(schemas))
    ajv.addSchema(correctedSchemas[name] ?? schema);
  const validate = ajv.getSchema("har.json#");
  if (validate === undefined)
    throw new Error("Pinned HAR root schema is unavailable");
  return validate;
};

/** Validate with pinned HAR 1.2 draft-06 schemas and the owned schema corrections. */
export const createHarValidator = (): ((
  value: unknown,
) => HarProducerAdaptations) => {
  const validate = (compiledHarValidator ??= compileHarValidator());
  return (value) => {
    const adaptations = allowObservedProducerRepresentations(value);
    if (!validate(value)) {
      const error = validate.errors?.[0];
      // AJV messages name the violated constraint, such as the missing
      // property, without restating any captured value.
      throw new CaptureFormatError(
        "malformed",
        error === undefined
          ? "HAR schema validation failed: unknown constraint."
          : `HAR schema validation failed: ${error.keyword} (${error.message ?? "no detail"}).`,
        error?.instancePath ?? "",
      );
    }
    return adaptations;
  };
};

const findProducerProfile = (
  name: unknown,
  version: unknown,
): HarProducerProfile | undefined => {
  for (let i = 0; i < HAR_PRODUCER_PROFILES.length; i += 1) {
    const profile = HAR_PRODUCER_PROFILES[i]!;
    if (profile.name === name && profile.version === version) return profile;
  }
  return undefined;
};

const adaptFailedTiming = (
  candidate: Record<string, unknown>,
  ordinal: number,
  failedRequests: number[],
): void => {
  const response = candidate.response;
  const timings = candidate.timings;
  if (
    !captureObject(response) ||
    typeof response._failureText !== "string" ||
    response._failureText.length === 0 ||
    !captureObject(timings)
  )
    return;
  let adapted = false;
  for (let i = 0; i < REQUIRED_TIMING_FIELDS.length; i += 1) {
    const field = REQUIRED_TIMING_FIELDS[i]!;
    if (timings[field] === -1) {
      timings[field] = 0;
      adapted = true;
    }
  }
  if (adapted) failedRequests.push(ordinal);
};

const adaptServerIpAddress = (
  profile: HarProducerProfile,
  candidate: Record<string, unknown>,
  ordinal: number,
  sets: { adaptedEntries: number[]; emptyAddressEntries: number[] },
): void => {
  const address = candidate.serverIPAddress;
  if (
    profile.bracketedIpv6 &&
    typeof address === "string" &&
    address.length > 2 &&
    address.charCodeAt(0) === 0x5b &&
    address.charCodeAt(address.length - 1) === 0x5d &&
    !address.includes("%")
  ) {
    const unwrapped = address.slice(1, -1);
    if (isIP(unwrapped) === 6) {
      candidate.serverIPAddress = unwrapped;
      sets.adaptedEntries.push(ordinal);
    }
  } else if (profile.emptyServerAddress && address === "") {
    // DevTools writes request.remoteAddress(), which stays "" when a request
    // has no remote endpoint (a failed connection, an aborted or internally
    // redirected request). serverIPAddress is optional, so only the
    // validation copy omits that empty value.
    delete candidate.serverIPAddress;
    sets.emptyAddressEntries.push(ordinal);
  }
};

/** Adapt only observed producer representations in the disposable validation copy. */
const allowObservedProducerRepresentations = (
  value: unknown,
): HarProducerAdaptations => {
  const none = {
    bracketedIpv6: null,
    emptyServerAddress: null,
    failedRequests: null,
  };
  if (!captureObject(value) || !captureObject(value.log)) return none;
  const log = value.log;
  const creator = log.creator;
  if (!captureObject(creator) || !Array.isArray(log.entries)) return none;
  const profile = findProducerProfile(creator.name, creator.version);
  if (profile === undefined) return none;
  const failedRequests: number[] = [];
  const adaptedEntries: number[] = [];
  const emptyAddressEntries: number[] = [];
  const addressSets = { adaptedEntries, emptyAddressEntries };
  const entries = log.entries;
  for (let ordinal = 0; ordinal < entries.length; ordinal += 1) {
    const candidate: unknown = entries[ordinal];
    if (!captureObject(candidate)) continue;
    // Playwright leaves required durations at -1 when a request fails before
    // response timing is available. Adapt only this observed sentinel in the
    // disposable validation copy; the recorded values remain unchanged.
    if (profile.unavailableFailedRequestTimings)
      adaptFailedTiming(candidate, ordinal, failedRequests);
    adaptServerIpAddress(profile, candidate, ordinal, addressSets);
    if (!profile.nullPostDataText) continue;
    const request = candidate.request;
    if (!captureObject(request)) continue;
    const body = request.postData;
    if (captureObject(body) && body.text === null) delete body.text;
  }
  const producer = profile.label ?? `${profile.name} ${profile.version}`;
  return {
    bracketedIpv6:
      adaptedEntries.length === 0
        ? null
        : { producer, entries: adaptedEntries },
    emptyServerAddress:
      emptyAddressEntries.length === 0
        ? null
        : { producer, entries: emptyAddressEntries },
    failedRequests:
      failedRequests.length === 0
        ? null
        : { producer, entries: failedRequests },
  };
};

const HAR_REQUEST_URL_FORMAT = "absolute-url";

// HAR 1.2 defines request.url only as the absolute request URL. har-schema's
// RFC 3986 `uri` format rejects URLs exactly as browsers serialize and send
// them, such as an unescaped `|` or `{` in the query. Keep every RFC 3986 URL
// admitted, even one WHATWG would rewrite. Otherwise admit only a spelling that
// WHATWG URL serialization reproduces unchanged, so a URL admitted by this
// branch reads the same under WHATWG as it was recorded.
const harRequestUrlValidator = (
  plugin: object,
): ((value: string) => boolean) => {
  const getFormat: unknown = Reflect.get(plugin, "get");
  const rfc3986 = isCallable(getFormat) ? getFormat("uri") : undefined;
  if (!isCallable(rfc3986))
    throw new Error("Pinned AJV uri format is unavailable");
  return (value) => rfc3986(value) === true || URL.parse(value)?.href === value;
};

const isCallable = (value: unknown): value is (argument: string) => unknown =>
  typeof value === "function";

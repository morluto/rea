import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Ajv, type ValidateFunction } from "ajv";
import { z } from "zod";
import { CaptureFormatError } from "./CaptureFormatError.js";
import { captureObject } from "./CaptureRedaction.js";

const REQUIRED_TIMING_FIELDS = ["send", "wait", "receive"] as const;
const OPTIONAL_TIMING_FIELDS = ["blocked", "dns", "connect", "ssl"] as const;

const durationSchema = { type: "number", minimum: 0 };
const optionalDurationSchema = {
  anyOf: [durationSchema, { const: -1 }],
};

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
  readonly version: string | { readonly minimumMajor: number };
  readonly label?: string;
  readonly bracketedIpv6?: true;
  readonly ipv6WithPort?: true;
  readonly emptyServerAddress?: true;
  readonly unmeasuredTimings?: true;
  readonly nullPostDataText?: true;
  readonly emptyCookieExpiry?: true;
  readonly nullStrings?: true;
  readonly cookieHeaderDates?: true;
  readonly nullPageTimings?: true;
  readonly firefoxOmissions?: true;
  readonly negativeTimings?: true;
  readonly signedTimings?: true;
  readonly unavailableTimings?: true;
  readonly reqableOmissions?: true;
  readonly failedRequests?: true;
}

const OBSERVED_CHARLES_VERSIONS = [
  "4.0",
  "4.1.3",
  "4.2",
  "4.2.1",
  "4.2.6",
  "4.2.7",
  "4.2.8",
  "4.5.5",
  "4.5.6",
  "4.6.1",
  "4.6.2",
  "4.6.3",
  "4.6.4",
  "5.2.1",
];

const OBSERVED_PROXYMAN_VERSIONS = ["2.5.3", "4.14.0", "6.7.0"];

const OBSERVED_REQABLE_VERSIONS = ["2.8.2", "2.33.12", "3.0.38", "3.2.23"];

const COOKIE_DATE =
  /^(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?), (\d{2})([- ])(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\2(?:\d{2}|\d{4}) \d{2}:\d{2}:\d{2} (?:GMT|UTC|[+-]0000)$/u;

const ADDRESS_WITH_PORT = /^([^%]+)\.(\d{1,5})$/u;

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
    unmeasuredTimings: true,
  },
  {
    name: "Playwright",
    version: "1.65.1",
    bracketedIpv6: true,
    unmeasuredTimings: true,
  },
  {
    name: "Playwright",
    version: "1.65.2",
    bracketedIpv6: true,
    unmeasuredTimings: true,
  },
  {
    name: "Playwright",
    version: "1.66.0",
    bracketedIpv6: true,
    unmeasuredTimings: true,
  },
  {
    name: "Playwright",
    version: "1.66.1",
    bracketedIpv6: true,
    unmeasuredTimings: true,
  },
  {
    name: "WebInspector",
    version: "537.36",
    label: "Chromium DevTools (WebInspector 537.36)",
    bracketedIpv6: true,
    emptyServerAddress: true,
    nullPageTimings: true,
    negativeTimings: true,
  },
  {
    name: "WebKit Web Inspector",
    version: "605.1.15",
    ipv6WithPort: true,
    emptyCookieExpiry: true,
    signedTimings: true,
  },
  {
    name: "WebKit Web Inspector",
    version: "1.0",
    ipv6WithPort: true,
    emptyCookieExpiry: true,
    signedTimings: true,
  },
  ...["12.2.3", "12.3.1"].map((version): HarProducerProfile => ({
    name: "mitmproxy",
    version,
    nullPostDataText: true,
    failedRequests: true,
  })),
  { name: "mitmproxy", version: "12.3.2", failedRequests: true },
  ...OBSERVED_CHARLES_VERSIONS.map((version): HarProducerProfile => ({
    name: "Charles Proxy",
    version,
    nullStrings: true,
    cookieHeaderDates: true,
  })),
  ...OBSERVED_PROXYMAN_VERSIONS.map((version): HarProducerProfile => ({
    name: "Proxyman",
    version,
    emptyServerAddress: true,
    unavailableTimings: true,
  })),
  ...OBSERVED_REQABLE_VERSIONS.map((version): HarProducerProfile => ({
    name: "Reqable",
    version,
    emptyServerAddress: true,
    unavailableTimings: true,
    reqableOmissions: true,
  })),
  {
    name: "Firefox",
    version: { minimumMajor: 76 },
    firefoxOmissions: true,
  },
];

const FIREFOX_CACHE_FIELDS = new Set([
  "expires",
  "eTag",
  "lastFetched",
  "fetchCount",
  "_dataSize",
  "_lastModified",
  "_device",
]);

interface HarEntryAdaptation {
  readonly producer: string;
  readonly entries: readonly number[];
}

interface HarProducerAdaptations {
  readonly bracketedIpv6: HarEntryAdaptation | null;
  readonly emptyServerAddress: HarEntryAdaptation | null;
  readonly unmeasuredTimings: HarEntryAdaptation | null;
  readonly emptyCookieExpiry: HarEntryAdaptation | null;
  readonly ipv6WithPort?: HarEntryAdaptation;
  readonly nullStrings?: HarEntryAdaptation;
  readonly cookieHeaderDates?: HarEntryAdaptation;
  readonly nullPageTimings?: { readonly producer: string };
  readonly firefoxOmissions?: HarEntryAdaptation;
  readonly negativeTimings?: HarEntryAdaptation;
  readonly signedTimings?: HarEntryAdaptation;
  readonly unavailableTimings?: HarEntryAdaptation;
  readonly reqableOmissions?: HarEntryAdaptation;
  readonly failedRequests?: HarEntryAdaptation;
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

export const createHarValidator = (): ((
  value: unknown,
) => HarProducerAdaptations) => {
  const validate = (compiledHarValidator ??= compileHarValidator());
  return (value) => {
    const adaptations = allowObservedProducerRepresentations(value);
    if (!validate(value)) {
      const error = validate.errors?.[0];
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
    if (profile.name === name && acceptsVersion(profile.version, version))
      return profile;
  }
  return undefined;
};

const acceptsVersion = (
  accepted: HarProducerProfile["version"],
  reported: unknown,
): boolean => {
  if (typeof accepted === "string") return accepted === reported;
  const major =
    typeof reported === "string" ? /^(\d+)\./u.exec(reported)?.[1] : undefined;
  return major !== undefined && Number(major) >= accepted.minimumMajor;
};

const omitNullPageTimings = (pages: unknown): boolean => {
  if (!Array.isArray(pages)) return false;
  let adapted = false;
  for (const page of pages as readonly unknown[]) {
    if (!captureObject(page) || !captureObject(page.pageTimings)) continue;
    for (const field of ["onContentLoad", "onLoad"]) {
      if (page.pageTimings[field] !== null) continue;
      delete page.pageTimings[field];
      adapted = true;
    }
  }
  return adapted;
};

const omitFirefoxCacheEntry = (candidate: Record<string, unknown>): boolean => {
  const { cache } = candidate;
  if (!captureObject(cache) || !captureObject(cache.afterRequest)) return false;
  const fields = Object.entries(cache.afterRequest);
  if (
    fields.length === 0 ||
    !fields.every(
      ([name, value]) =>
        FIREFOX_CACHE_FIELDS.has(name) && typeof value === "string",
    )
  )
    return false;
  delete cache.afterRequest;
  return true;
};

const fillEmptyTimings = (candidate: Record<string, unknown>): boolean => {
  const { timings } = candidate;
  if (!captureObject(timings) || Object.keys(timings).length > 0) return false;
  for (const field of REQUIRED_TIMING_FIELDS) timings[field] = 0;
  return true;
};

const fillUnavailableSizes = ({
  request,
  response,
}: Record<string, unknown>): boolean => {
  let adapted = false;
  if (captureObject(request) && request.headersSize === null) {
    request.headersSize = -1;
    adapted = true;
  }
  if (!captureObject(response)) return adapted;
  if (response.headersSize === undefined) {
    response.headersSize = -1;
    adapted = true;
  }
  const { content } = response;
  if (captureObject(content) && content.size === undefined) {
    content.size = 0;
    adapted = true;
  }
  return adapted;
};

const adaptFirefoxOmissions = (candidate: Record<string, unknown>): boolean =>
  [
    omitFirefoxCacheEntry(candidate),
    fillEmptyTimings(candidate),
    fillUnavailableSizes(candidate),
  ].includes(true);

const isFiniteNegative = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value < 0;

const adaptNegativeTimings = ({
  timings,
}: Record<string, unknown>): boolean => {
  if (!captureObject(timings)) return false;
  let adapted = false;
  if (isFiniteNegative(timings.wait)) {
    timings.wait = 0;
    adapted = true;
  }
  if (isFiniteNegative(timings.blocked) && timings.blocked !== -1) {
    timings.blocked = -1;
    adapted = true;
  }
  return adapted;
};

const adaptSignedTimings = ({ timings }: Record<string, unknown>): boolean => {
  if (!captureObject(timings)) return false;
  let adapted = false;
  for (const field of REQUIRED_TIMING_FIELDS) {
    if (!isFiniteNegative(timings[field])) continue;
    timings[field] = 0;
    adapted = true;
  }
  for (const field of OPTIONAL_TIMING_FIELDS) {
    if (!isFiniteNegative(timings[field]) || timings[field] === -1) continue;
    timings[field] = -1;
    adapted = true;
  }
  return adapted;
};

const fillUnavailableTimings = ({
  timings,
}: Record<string, unknown>): boolean => {
  if (!captureObject(timings)) return false;
  let adapted = false;
  for (let i = 0; i < REQUIRED_TIMING_FIELDS.length; i += 1) {
    const field = REQUIRED_TIMING_FIELDS[i]!;
    if (timings[field] === -1) {
      timings[field] = 0;
      adapted = true;
    }
  }
  return adapted;
};

const fillUnmeasuredTimings = (candidate: Record<string, unknown>): boolean => {
  const adapted = fillUnavailableTimings(candidate);
  if (candidate.time !== -1) return adapted;
  candidate.time = 0;
  return true;
};

const adaptReqableOmissions = (candidate: Record<string, unknown>): boolean => {
  const { response } = candidate;
  if (!captureObject(response)) return false;
  let adapted = false;
  if (response.status === 0) {
    if (response.statusText === undefined) {
      response.statusText = "";
      adapted = true;
    }
    if (candidate.time === -1) {
      candidate.time = 0;
      adapted = true;
    }
  }
  const { content } = response;
  if (captureObject(content) && content.mimeType === undefined) {
    content.mimeType = "";
    adapted = true;
  }
  return adapted;
};

const fillFailedRequestContent = ({
  response,
}: Record<string, unknown>): boolean => {
  if (!captureObject(response) || response.status !== 0) return false;
  const { content } = response;
  if (!captureObject(content) || Object.keys(content).length > 0) return false;
  content.size = 0;
  content.mimeType = "";
  return true;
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
    delete candidate.serverIPAddress;
    sets.emptyAddressEntries.push(ordinal);
  }
};

const removeIpv6Port = (candidate: Record<string, unknown>): boolean => {
  const { serverIPAddress } = candidate;
  if (typeof serverIPAddress !== "string") return false;
  const [, address, port] = ADDRESS_WITH_PORT.exec(serverIPAddress) ?? [];
  if (address === undefined || isIP(address) !== 6 || Number(port) > 65_535)
    return false;
  candidate.serverIPAddress = address;
  return true;
};

const omitEmptyCookieExpiry = (candidate: Record<string, unknown>): boolean => {
  const response = candidate.response;
  if (!captureObject(response) || !Array.isArray(response.cookies))
    return false;
  let adapted = false;
  for (const cookie of response.cookies as readonly unknown[]) {
    if (!captureObject(cookie) || cookie.expires !== "") continue;
    delete cookie.expires;
    adapted = true;
  }
  return adapted;
};

const isCookieDate = (value: string): boolean => {
  const day = COOKIE_DATE.exec(value)?.[1];
  return day !== undefined && new Date(value).getUTCDate() === Number(day);
};

const omitCookieHeaderDates = ({
  response,
}: Record<string, unknown>): boolean => {
  if (!captureObject(response) || !Array.isArray(response.cookies))
    return false;
  let adapted = false;
  for (const cookie of response.cookies as readonly unknown[]) {
    if (
      !captureObject(cookie) ||
      typeof cookie.expires !== "string" ||
      !isCookieDate(cookie.expires)
    )
      continue;
    delete cookie.expires;
    adapted = true;
  }
  return adapted;
};

const replaceNullStrings = (
  owner: unknown,
  fields: readonly string[],
): boolean => {
  if (!captureObject(owner)) return false;
  let adapted = false;
  for (const field of fields) {
    if (owner[field] !== null) continue;
    owner[field] = "";
    adapted = true;
  }
  return adapted;
};

const omitNullCookieStrings = (cookies: unknown): boolean => {
  if (!Array.isArray(cookies)) return false;
  let adapted = false;
  for (const cookie of cookies as readonly unknown[]) {
    if (!captureObject(cookie)) continue;
    for (const field of ["domain", "comment"]) {
      if (cookie[field] !== null) continue;
      delete cookie[field];
      adapted = true;
    }
  }
  return adapted;
};

const adaptNullStrings = (candidate: Record<string, unknown>): boolean => {
  const { request, response } = candidate;
  const adapted = [
    captureObject(request) &&
      replaceNullStrings(request.postData, ["mimeType"]),
    replaceNullStrings(response, ["statusText", "redirectURL"]),
    captureObject(response) &&
      replaceNullStrings(response.content, ["mimeType"]),
    captureObject(response) && omitNullCookieStrings(response.cookies),
  ];
  return adapted.includes(true);
};

const allowObservedProducerRepresentations = (
  value: unknown,
): HarProducerAdaptations => {
  const none = {
    bracketedIpv6: null,
    emptyServerAddress: null,
    unmeasuredTimings: null,
    emptyCookieExpiry: null,
  };
  if (!captureObject(value) || !captureObject(value.log)) return none;
  const log = value.log;
  const creator = log.creator;
  if (!captureObject(creator) || !Array.isArray(log.entries)) return none;
  const profile = findProducerProfile(creator.name, creator.version);
  if (profile === undefined) return none;
  const unmeasuredTimingEntries: number[] = [];
  const adaptedEntries: number[] = [];
  const emptyAddressEntries: number[] = [];
  const ipv6WithPortEntries: number[] = [];
  const emptyExpiryEntries: number[] = [];
  const nullPageTimings =
    profile.nullPageTimings === true && omitNullPageTimings(log.pages);
  const nullStringEntries: number[] = [];
  const cookieHeaderDateEntries: number[] = [];
  const firefoxOmissionEntries: number[] = [];
  const negativeTimingEntries: number[] = [];
  const signedTimingEntries: number[] = [];
  const unavailableTimingEntries: number[] = [];
  const reqableOmissionEntries: number[] = [];
  const failedRequestEntries: number[] = [];
  const addressSets = { adaptedEntries, emptyAddressEntries };
  const entries = log.entries;
  for (let ordinal = 0; ordinal < entries.length; ordinal += 1) {
    const candidate: unknown = entries[ordinal];
    if (!captureObject(candidate)) continue;
    if (profile.unmeasuredTimings && fillUnmeasuredTimings(candidate))
      unmeasuredTimingEntries.push(ordinal);
    if (profile.unavailableTimings && fillUnavailableTimings(candidate))
      unavailableTimingEntries.push(ordinal);
    if (profile.reqableOmissions && adaptReqableOmissions(candidate))
      reqableOmissionEntries.push(ordinal);
    if (profile.failedRequests && fillFailedRequestContent(candidate))
      failedRequestEntries.push(ordinal);
    adaptServerIpAddress(profile, candidate, ordinal, addressSets);
    if (profile.ipv6WithPort && removeIpv6Port(candidate))
      ipv6WithPortEntries.push(ordinal);
    if (profile.emptyCookieExpiry && omitEmptyCookieExpiry(candidate))
      emptyExpiryEntries.push(ordinal);
    if (profile.nullStrings && adaptNullStrings(candidate))
      nullStringEntries.push(ordinal);
    if (profile.cookieHeaderDates && omitCookieHeaderDates(candidate))
      cookieHeaderDateEntries.push(ordinal);
    if (profile.firefoxOmissions && adaptFirefoxOmissions(candidate))
      firefoxOmissionEntries.push(ordinal);
    if (profile.negativeTimings && adaptNegativeTimings(candidate))
      negativeTimingEntries.push(ordinal);
    if (profile.signedTimings && adaptSignedTimings(candidate))
      signedTimingEntries.push(ordinal);
    if (!profile.nullPostDataText) continue;
    const request = candidate.request;
    if (!captureObject(request)) continue;
    const body = request.postData;
    if (captureObject(body) && body.text === null) delete body.text;
  }
  const producer =
    profile.label ??
    `${profile.name} ${typeof profile.version === "string" ? profile.version : `${String(profile.version.minimumMajor)} or later`}`;
  return {
    bracketedIpv6:
      adaptedEntries.length === 0
        ? null
        : { producer, entries: adaptedEntries },
    emptyServerAddress:
      emptyAddressEntries.length === 0
        ? null
        : { producer, entries: emptyAddressEntries },
    unmeasuredTimings:
      unmeasuredTimingEntries.length === 0
        ? null
        : { producer, entries: unmeasuredTimingEntries },
    emptyCookieExpiry:
      emptyExpiryEntries.length === 0
        ? null
        : { producer, entries: emptyExpiryEntries },
    ...(ipv6WithPortEntries.length === 0
      ? {}
      : { ipv6WithPort: { producer, entries: ipv6WithPortEntries } }),
    ...(nullPageTimings ? { nullPageTimings: { producer } } : {}),
    ...(nullStringEntries.length === 0
      ? {}
      : { nullStrings: { producer, entries: nullStringEntries } }),
    ...(cookieHeaderDateEntries.length === 0
      ? {}
      : {
          cookieHeaderDates: { producer, entries: cookieHeaderDateEntries },
        }),
    ...(firefoxOmissionEntries.length === 0
      ? {}
      : { firefoxOmissions: { producer, entries: firefoxOmissionEntries } }),
    ...(negativeTimingEntries.length === 0
      ? {}
      : { negativeTimings: { producer, entries: negativeTimingEntries } }),
    ...(signedTimingEntries.length === 0
      ? {}
      : { signedTimings: { producer, entries: signedTimingEntries } }),
    ...(unavailableTimingEntries.length === 0
      ? {}
      : {
          unavailableTimings: { producer, entries: unavailableTimingEntries },
        }),
    ...(reqableOmissionEntries.length === 0
      ? {}
      : { reqableOmissions: { producer, entries: reqableOmissionEntries } }),
    ...(failedRequestEntries.length === 0
      ? {}
      : { failedRequests: { producer, entries: failedRequestEntries } }),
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

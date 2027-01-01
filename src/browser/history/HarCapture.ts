import { captureBudgets } from "./CaptureBudgets.js";
import { LosslessNumber } from "lossless-json";
import { parseCaptureJson } from "./CaptureJson.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { isCanonicalBase64 } from "../../domain/stringPatterns.js";
import type {
  WebNetworkCapture,
  WebNetworkCaptureRecord,
} from "../../domain/webNetworkCapture.js";
import { CaptureFormatError } from "./CaptureFormatError.js";
import {
  CaptureRedaction,
  captureObject,
  capturePointer,
} from "./CaptureRedaction.js";
import { createHarValidator } from "./HarSchema.js";
import { HAR_CAPTURE_PROVIDER_IDENTITY } from "./CaptureProviderIdentities.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { trimTrailing } from "../../kernel/trimEdges.js";
import { setJsonProperty } from "../../kernel/setJsonProperty.js";

type DecodedCapture = Omit<
  WebNetworkCapture,
  "artifact" | "format" | "runtime_attribution" | "limitations"
> & { limitations?: string[] };
type Projection = Pick<
  WebNetworkCaptureRecord,
  "reported" | "numeric_literals" | "binary_fields" | "redactions"
>;

const validateHarDocument = (raw: unknown) =>
  createHarValidator()(projectHar(raw, [], "validation").reported);

export const decodeHarCapture = (
  text: string,
  sensitiveValues: readonly string[],
): DecodedCapture => {
  const raw = parseCaptureJson(text, "HAR");
  const adaptations = validateHarDocument(raw);
  const ipv6Adaptation = adaptations.bracketedIpv6;
  const { unmeasuredTimings } = adaptations;
  const unmeasuredTimingEntries = new Set(unmeasuredTimings?.entries);
  const adaptedIpv6Entries = new Set(ipv6Adaptation?.entries);
  const emptyAddressAdaptation = adaptations.emptyServerAddress;
  const emptyAddressEntries = new Set(emptyAddressAdaptation?.entries);
  const emptyExpiryAdaptation = adaptations.emptyCookieExpiry;
  const emptyExpiryEntries = new Set(emptyExpiryAdaptation?.entries);
  const nullStringAdaptation = adaptations.nullStrings;
  const nullStringEntries = new Set(nullStringAdaptation?.entries);
  const {
    ipv6WithPort,
    cookieHeaderDates,
    firefoxOmissions,
    negativeTimings,
    signedTimings,
    unavailableTimings,
    reqableOmissions,
    failedRequests,
  } = adaptations;
  const ipv6WithPortEntries = new Set(ipv6WithPort?.entries);
  const cookieHeaderDateEntries = new Set(cookieHeaderDates?.entries);
  const firefoxOmissionEntries = new Set(firefoxOmissions?.entries);
  const negativeTimingEntries = new Set(negativeTimings?.entries);
  const signedTimingEntries = new Set(signedTimings?.entries);
  const unavailableTimingEntries = new Set(unavailableTimings?.entries);
  const reqableOmissionEntries = new Set(reqableOmissions?.entries);
  const failedRequestEntries = new Set(failedRequests?.entries);
  const ipv6Limitations =
    ipv6Adaptation === null
      ? []
      : [
          `This capture declares ${ipv6Adaptation.producer} and reports bracketed IPv6 serverIPAddress. Original spellings are retained; brackets were removed only from valid IPv6 values in the validation copy. Producer declarations are not authenticated.`,
        ];
  if (
    !captureObject(raw) ||
    !captureObject(raw.log) ||
    !Array.isArray(raw.log.entries)
  )
    throw new CaptureFormatError("malformed", "HAR must contain log.entries.");
  if (raw.log.version !== "1.2")
    throw new CaptureFormatError(
      "unsupported",
      "Only the pinned HAR 1.2 schema profile is supported.",
      "/log/version",
    );
  const entries = raw.log.entries;
  const recordsExcluded = ["log", "entries"].some((key) =>
    sensitiveValues.some((literal) => key.includes(literal)),
  );
  const container = projectHar(
    { ...raw, log: { ...raw.log, entries: null } },
    sensitiveValues,
    "container",
  );
  const records = entries.map((entry, ordinal): WebNetworkCaptureRecord => {
    const projected = projectHar(
      entry,
      sensitiveValues,
      "entry",
      capturePointer("/log/entries", String(ordinal)),
    );
    const projection: Projection = recordsExcluded
      ? {
          reported: null,
          numeric_literals: [],
          binary_fields: [],
          redactions: [{ pointer: "", reason: "explicit-sensitive-value" }],
        }
      : projected;
    return {
      ordinal,
      location: recordsExcluded
        ? { kind: "unknown", reason: "explicit-sensitive-value" }
        : { kind: "json-pointer", pointer: `/log/entries/${ordinal}` },
      ...projection,
      limitations: [
        "HAR text without an encoding declaration is producer-decoded Unicode. Unsupported declared body encodings remain opaque; original body bytes remain unknown unless content explicitly uses valid base64. Declared sizes are preserved independently of retained bytes. mitmproxy 12.2.3/12.3.1 SaveHar may report null optional postData.text; that null is retained and omitted only from the upstream validation copy.",
        ...(adaptedIpv6Entries.has(ordinal) ? ipv6Limitations : []),
        ...(ipv6WithPort !== undefined && ipv6WithPortEntries.has(ordinal)
          ? [
              `This capture declares ${ipv6WithPort.producer} and reports an IPv6 serverIPAddress that ends with a dot and the port. The recorded value is retained; the port was removed only in the validation copy. _serverPort can hold the last group of the address instead of the port. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(emptyAddressAdaptation !== null && emptyAddressEntries.has(ordinal)
          ? [
              `This capture declares ${emptyAddressAdaptation.producer} and reports an empty serverIPAddress. The empty value is retained; only the validation copy omits the optional field. The server address is unknown. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(emptyExpiryAdaptation !== null && emptyExpiryEntries.has(ordinal)
          ? [
              `This capture declares ${emptyExpiryAdaptation.producer} and reports a response cookie with an empty expires, which its HAR writer emits when it has no expiry date for the cookie. The empty value is retained; only the validation copy omits the optional field. Whether the cookie ends with the session is unknown: some WebKit versions also write an empty value for Max-Age, and REA excludes the Set-Cookie value that would tell. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(nullStringAdaptation !== undefined && nullStringEntries.has(ordinal)
          ? [
              `This capture declares ${nullStringAdaptation.producer} and reports null where HAR requires text, in one or more of request.postData.mimeType, response.statusText, response.redirectURL, response.content.mimeType or a response cookie's domain or comment. The nulls are retained; only the validation copy uses an empty string for required fields and omits the optional cookie fields. A null value is unknown, not empty. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(cookieHeaderDates !== undefined &&
        cookieHeaderDateEntries.has(ordinal)
          ? [
              `This capture declares ${cookieHeaderDates.producer} and reports a response cookie's expires as an HTTP date, such as "Thu, 01-Jan-1970 00:00:01 GMT", where HAR requires an ISO 8601 date. The recorded text is retained; only the validation copy omits the optional field. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(firefoxOmissions !== undefined &&
        firefoxOmissionEntries.has(ordinal)
          ? [
              `This capture declares ${firefoxOmissions.producer} and leaves out values that HAR requires, in one or more of cache.afterRequest, timings, request.headersSize, response.headersSize or response.content.size. The recorded values are retained; only the validation copy omits the cache entry and fills in the others. A missing value is unknown, and a time of 0 with empty timings is not a measurement. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(negativeTimings !== undefined && negativeTimingEntries.has(ordinal)
          ? [
              `This capture declares ${negativeTimings.producer} and reports a negative timings.wait, or a negative timings.blocked other than -1, which its HAR writer can calculate for a redirect, a cached response or a request without a response. The recorded values are retained; only the validation copy replaces them. A negative time is not a measurement. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(signedTimings !== undefined && signedTimingEntries.has(ordinal)
          ? [
              `This capture declares ${signedTimings.producer} and reports a negative time in timings, other than the -1 that HAR allows for optional timings. Its HAR writer subtracts recorded instants without a lower bound, so an instant recorded out of order gives a negative time. The recorded values are retained; only the validation copy replaces them. A negative time is not a measurement. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(unavailableTimings !== undefined &&
        unavailableTimingEntries.has(ordinal)
          ? [
              `This capture declares ${unavailableTimings.producer} and reports -1 for one or more of timings.send, timings.wait or timings.receive, which HAR requires to be nonnegative. The recorded values are retained; only the validation copy replaces them. A time of -1 is unknown, not a measurement, and the other timings may be placeholders too. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(reqableOmissions !== undefined &&
        reqableOmissionEntries.has(ordinal)
          ? [
              `This capture declares ${reqableOmissions.producer} and leaves out response.content.mimeType, or reports response.status 0 without response.statusText or with a time of -1. The recorded values are retained; only the validation copy fills them in. A missing media type is unknown, and a response with status 0 was not recorded, so its sizes are not measurements. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(failedRequests !== undefined && failedRequestEntries.has(ordinal)
          ? [
              `This capture declares ${failedRequests.producer} and reports response.status 0 with an empty response.content, which its HAR writer emits when it has no response to record, such as after a refused connection. The recorded values are retained; only the validation copy fills in the missing size and media type. The entry records no response. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(unmeasuredTimings !== null && unmeasuredTimingEntries.has(ordinal)
          ? [
              `This capture declares ${unmeasuredTimings.producer} and reports unavailable timings (-1) in one or more of time, timings.send, timings.wait or timings.receive. Its HAR writer leaves -1 where it measured nothing, such as for a failed or unfinished request, a WebSocket or an open event stream. The recorded values are retained; only the validation copy replaces them. A time of -1 is unknown, and the entry time can leave out parts that were not measured. Producer declarations are not authenticated.`,
            ]
          : []),
        ...(recordsExcluded
          ? [
              "This record's payload and sidecars are excluded because its structural ancestor property was explicitly marked sensitive.",
            ]
          : []),
      ],
    };
  });
  return {
    decoder: { ...HAR_CAPTURE_PROVIDER_IDENTITY },
    container: {
      reported: container.reported,
      numeric_literals: container.numeric_literals,
      redactions: container.redactions,
      records_pointer: recordsExcluded ? null : "/log/entries",
    },
    ...(adaptations.nullPageTimings === undefined
      ? {}
      : {
          limitations: [
            `This capture declares ${adaptations.nullPageTimings.producer} and reports null for onContentLoad or onLoad of one or more pages, which its HAR writer does when it recorded no such event for the page before the export. REA omits those optional fields only from its validation copy. A null page time is unknown, and requests that had not finished may be missing. Producer declarations are not authenticated.`,
          ],
        }),
    total_records: records.length,
    records,
  };
};

export const projectRecordedHarEntry = (
  value: unknown,
  sensitiveValues: readonly string[],
): Projection => projectHar(value, sensitiveValues, "entry");

const projectHar = (
  value: unknown,
  sensitiveValues: readonly string[],
  scope: "validation" | "container" | "entry",
  origin = "",
): Projection => {
  const maxDepth = captureBudgets().depth;
  if (scope === "validation") {
    const path: string[] = [];
    const buildPointer = (): string => {
      let ptr = "";
      for (let i = 0; i < path.length; i += 1)
        ptr = capturePointer(ptr, path[i]!);
      return ptr;
    };
    const visitValidation = (item: unknown, depth: number): JsonValue => {
      if (depth > maxDepth)
        throw new CaptureFormatError(
          { name: "nesting-depth", maximum: maxDepth },
          `HAR exceeds max_nesting_depth (${String(maxDepth)} levels).`,
          buildPointer(),
        );
      if (item instanceof LosslessNumber)
        return validationNumber(item.value, path);
      if (
        typeof item === "string" ||
        item === null ||
        typeof item === "boolean"
      )
        return item;
      if (Array.isArray(item)) {
        const out = new Array<JsonValue>(item.length);
        for (let index = 0; index < item.length; index += 1) {
          path.push(String(index));
          out[index] = visitValidation(item[index], depth + 1);
          path.pop();
        }
        return out;
      }
      if (captureObject(item)) {
        const out: Record<string, JsonValue> = {};
        for (const [key, child] of Object.entries(item)) {
          path.push(key);
          const projected = visitValidation(child, depth + 1);
          path.pop();
          setJsonProperty(out, key, projected);
        }
        return out;
      }
      throw new CaptureFormatError(
        "malformed",
        "HAR parser returned a non-JSON value.",
        buildPointer(),
      );
    };
    return {
      reported: visitValidation(value, 0),
      numeric_literals: [],
      binary_fields: [],
      redactions: [],
    };
  }
  const redactor = new CaptureRedaction(
    sensitiveValues,
    scope === "entry" ? value : undefined,
  );
  const numeric_literals: Projection["numeric_literals"] = [];
  const binary_fields: Projection["binary_fields"] = [];
  const projectNumber = (item: LosslessNumber, pointer: string): JsonValue => {
    const number = redactor.number(item, pointer);
    if (number === null) return null;
    numeric_literals.push({
      pointer,
      producer_type: "json-number",
      literal: number.literal,
    });
    return number.reported;
  };
  const visit = (
    item: unknown,
    pointer: string,
    depth: number,
    parent?: Readonly<Record<string, unknown>>,
  ): JsonValue => {
    if (depth > maxDepth)
      throw new CaptureFormatError(
        { name: "nesting-depth", maximum: maxDepth },
        `HAR exceeds max_nesting_depth (${String(maxDepth)} levels).`,
        pointer,
      );
    if (
      scope === "entry" &&
      parent !== undefined &&
      redactor.harCredential(pointer, parent)
    )
      return redactor.credential(pointer);
    if (item instanceof LosslessNumber) return projectNumber(item, pointer);
    if (typeof item === "string") {
      if (
        scope === "entry" &&
        pointer === "/response/content/text" &&
        parent?.encoding === "base64"
      ) {
        const { bytes, contentBase64 } = decodeHarBase64(
          item,
          `${origin}${pointer}`,
        );
        const sha256 = sha256Hex(bytes);
        const hidden =
          redactor.sensitiveBytes(bytes) ||
          sensitiveValues.some(
            (literal) =>
              item.includes(literal) ||
              contentBase64.includes(literal) ||
              sha256.includes(literal) ||
              String(bytes.length).includes(literal),
          );
        binary_fields.push(
          hidden
            ? {
                pointer,
                representation: "har-base64-content",
                state: "redacted",
                content_base64: null,
                bytes: null,
                sha256: null,
              }
            : {
                pointer,
                representation: "har-base64-content",
                state: "retained",
                content_base64: contentBase64,
                bytes: bytes.length,
                sha256,
              },
        );
        if (hidden) {
          redactor.redactions.push({
            pointer,
            reason: "explicit-sensitive-value",
          });
          return null;
        }
      }
      return redactor.text(
        item,
        pointer,
        scope === "entry"
          ? redactor.harTransportUrl(pointer, parent)
          : undefined,
      );
    }
    if (item === null || typeof item === "boolean") return item;
    if (Array.isArray(item))
      return item.map((child, index) =>
        visit(child, capturePointer(pointer, String(index)), depth + 1),
      );
    if (captureObject(item)) {
      const checkSensitive = sensitiveValues.length > 0;
      const out: Record<string, JsonValue> = {};
      for (const [key, child] of Object.entries(item)) {
        if (
          checkSensitive &&
          sensitiveValues.some((literal) => key.includes(literal))
        ) {
          const beforeNumbers = numeric_literals.length;
          const beforeBinaries = binary_fields.length;
          const beforeRedactions = redactor.redactions.length;
          visit(child, capturePointer(pointer, key), depth + 1, item);
          numeric_literals.splice(beforeNumbers);
          binary_fields.splice(beforeBinaries);
          redactor.redactions.splice(beforeRedactions);
          redactor.redactions.push({
            pointer,
            reason: "explicit-sensitive-value",
            scope: "property-name",
          });
          continue;
        }
        const value = visit(
          child,
          capturePointer(pointer, key),
          depth + 1,
          item,
        );
        setJsonProperty(out, key, value);
      }
      return out;
    }
    throw new CaptureFormatError(
      "malformed",
      "HAR parser returned a non-JSON value.",
      pointer,
    );
  };
  return {
    reported: visit(value, "", 0),
    numeric_literals,
    binary_fields,
    redactions: redactor.redactions,
  };
};

const validationNumber = (literal: string, path: readonly string[]): number => {
  const nearest = Number(literal);
  if (Number.isFinite(nearest)) {
    if (!Number.isInteger(nearest)) return nearest;
  } else if (
    path.length === 5 &&
    path[0] === "log" &&
    path[1] === "entries" &&
    path[3] === "timings"
  ) {
    return nearest;
  }
  if (integerLexeme(literal)) return nearest;
  return literal.startsWith("-") ? -0.5 : 0.5;
};

const integerLexeme = (literal: string): boolean => {
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (match === null) return false;
  const [, whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`;
  const significant = trimTrailing(digits, (character) => character === "0");
  if (significant.length === 0) return true;
  const trailingZeros = digits.length - significant.length;
  return Number(exponent) - fraction.length + trailingZeros >= 0;
};

const decodeHarBase64 = (value: string, pointer: string) => {
  const compact = value.replace(/[\t\n\r ]/g, "");
  if (!isCanonicalBase64(compact))
    throw new CaptureFormatError(
      "malformed",
      "HAR content declares base64 but its text is not valid canonical base64 (ASCII whitespace is allowed).",
      pointer,
    );
  return { bytes: Buffer.from(compact, "base64"), contentBase64: compact };
};

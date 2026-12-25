import { z } from "zod";
import { readRecordedResponseDeclaration } from "./recordedResponseBody.js";
import {
  parseRecordedTransportUrl,
  parseUrlQueryParameterNames,
} from "../recordedTransportUrl.js";

export const ROUTE_RULES = ["numeric", "uuid", "hex", "iso-date"] as const;
export type RouteRule = (typeof ROUTE_RULES)[number];

export interface RouteSegment {
  readonly segment_index: number;
  readonly rule: RouteRule;
  readonly value: string;
}

export interface RouteTemplate {
  readonly template: string;
  readonly rules: string;
  readonly segments: readonly RouteSegment[];
}

export type RequestLineExclusion =
  | "url-redacted"
  | "url-unparseable"
  | "request-unavailable"
  | "method-unavailable";

export type RecordedRequestLine =
  | { readonly kind: "excluded"; readonly reason: RequestLineExclusion }
  | {
      readonly kind: "line";
      readonly method: string;
      readonly origin: string;
      readonly path: string;
      readonly query: string | undefined;
      readonly status: number | null;
      readonly rawMime: string;
    };

export type Reserve = (bytes: number) => boolean;

const requestSchema = z.object({
  request: z.object({ url: z.unknown(), method: z.unknown() }),
});
/** Header names by the surface they appeared in; values are never read. */
export interface RecordedHeaderNames {
  readonly request: ReadonlySet<string>;
  readonly cookie: ReadonlySet<string>;
  readonly setCookie: ReadonlySet<string>;
  readonly unreadableMember: boolean;
}
const recordedName = z.string();
const recordedNamesBytes = (value: unknown): number => {
  if (!Array.isArray(value)) return 0;
  let bytes = ENTRY_BYTES * value.length;
  for (const member of value)
    if (typeof member === "object" && member !== null && "name" in member) {
      const name: unknown = (member as { readonly name: unknown }).name;
      if (typeof name === "string") bytes += textBytes(name.length);
    }
  return bytes;
};
const memberNames = (value: unknown): readonly unknown[] =>
  Array.isArray(value)
    ? value.map((member: unknown) =>
        typeof member === "object" && member !== null && "name" in member
          ? (member as { readonly name: unknown }).name
          : undefined,
      )
    : [];
export const readRecordedHeaderNames = (
  reported: unknown,
  temporary: Reserve,
): RecordedHeaderNames | null => {
  const record =
    typeof reported === "object" && reported !== null
      ? (reported as {
          readonly request?: unknown;
          readonly response?: unknown;
        })
      : {};
  const request =
    typeof record.request === "object" && record.request !== null
      ? (record.request as {
          readonly headers?: unknown;
          readonly cookies?: unknown;
        })
      : {};
  const response =
    typeof record.response === "object" && record.response !== null
      ? (record.response as { readonly cookies?: unknown })
      : {};
  const arrays = [request.headers, request.cookies, response.cookies];
  if (!temporary(RECORD_SCRATCH_BYTES)) return null;
  for (const array of arrays) {
    const bytes = recordedNamesBytes(array);
    if (bytes > 0 && !temporary(bytes)) return null;
  }
  const groups = arrays.map(memberNames);
  const unreadableCollection = arrays.some(
    (value) => value !== undefined && !Array.isArray(value),
  );
  const names = (members: readonly unknown[]) => {
    const selected = new Set<string>();
    for (const member of members) {
      const parsed = recordedName.safeParse(member);
      if (parsed.success) selected.add(parsed.data);
    }
    return selected;
  };
  return {
    request: names(groups[0]!),
    cookie: names(groups[1]!),
    setCookie: names(groups[2]!),
    unreadableMember:
      unreadableCollection ||
      groups.some((members) =>
        members.some((member) => typeof member !== "string"),
      ),
  };
};
export const GROUP_BYTES = 2048;
export const SEGMENT_BYTES = 1024;
export const ENTRY_BYTES = 128;
export const RECORD_SCRATCH_BYTES = 512;
export const CAPTURE_CONTAINER_BYTES = 512;
const SEGMENT_SCRATCH_BYTES = 512;
export const textBytes = (length: number): number => 32 + length * 14;

export const routePartCount = (template: string): number => {
  let count = 1;
  for (const character of template) if (character === "/") count += 1;
  return count;
};
export const segmentRule = (value: string): RouteRule | null => {
  if (/^[0-9]+$/u.test(value)) return "numeric";
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      value,
    )
  )
    return "uuid";
  if (/^[0-9a-f]{32,}$/iu.test(value)) return "hex";
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value
    )
      return "iso-date";
  }
  return null;
};

export const scanRouteTemplate = (
  path: string,
  temporary: Reserve,
): RouteTemplate | null => {
  const segments: RouteSegment[] = [];
  const parts: string[] = [];
  const rules: string[] = [];
  let templateLength = path.length;
  let rulesLength = 0;
  let copied = 0;
  let index = 0;
  let start = 1;
  for (;;) {
    const slash = path.indexOf("/", start);
    const end = slash < 0 ? path.length : slash;
    const value = path.slice(start, end);
    const rule = segmentRule(value);
    if (rule !== null) {
      if (!temporary(SEGMENT_SCRATCH_BYTES)) return null;
      const placeholder = `{${rule}}`;
      const identity = `${index}:${rule};`;
      segments.push({ segment_index: index, rule, value });
      parts.push(path.slice(copied, start), placeholder);
      rules.push(identity);
      templateLength += placeholder.length - value.length;
      rulesLength += identity.length;
      copied = end;
    }
    if (slash < 0) break;
    start = slash + 1;
    index += 1;
  }
  if (segments.length === 0) return { template: path, rules: "", segments };
  if (!temporary(textBytes(templateLength) + textBytes(rulesLength)))
    return null;
  parts.push(path.slice(copied));
  return { template: parts.join(""), rules: rules.join(""), segments };
};

export const readRecordedRequestLine = (
  reported: unknown,
  includeQuery: boolean,
  temporary: Reserve,
): RecordedRequestLine | null => {
  const excluded = (reason: RequestLineExclusion): RecordedRequestLine => ({
    kind: "excluded",
    reason,
  });
  const request = requestSchema.safeParse(reported);
  if (!request.success) return excluded("request-unavailable");
  const { url, method } = request.data.request;
  if (url === null) return excluded("url-redacted");
  if (typeof url !== "string") return excluded("url-unparseable");
  if (!temporary(RECORD_SCRATCH_BYTES + textBytes(url.length))) return null;
  const parsed = parseRecordedTransportUrl(url, { includeQuery });
  if (parsed.origin === null) return excluded("url-unparseable");
  if (typeof method !== "string" || method.length === 0)
    return excluded("method-unavailable");
  if (parsed.path === null) return excluded("url-unparseable");
  const response = readRecordedResponseDeclaration(reported);
  const mime = response?.content?.mimeType;
  const rawMime = typeof mime === "string" ? mime : "";
  if (!temporary(textBytes(rawMime.length))) return null;
  return {
    kind: "line",
    method,
    origin: parsed.origin,
    path: parsed.path,
    query: parsed.query,
    status: response?.status ?? null,
    rawMime,
  };
};

export const readQueryParameterNames = (
  query: string | undefined,
  temporary: Reserve,
): ReadonlySet<string> | undefined | null => {
  if (query === undefined) return undefined;
  let pairs = query.length > 1 ? 1 : 0;
  for (const character of query) if (character === "&") pairs += 1;
  if (
    !temporary(
      RECORD_SCRATCH_BYTES + textBytes(query.length) + pairs * ENTRY_BYTES * 4,
    )
  )
    return null;
  return new Set(parseUrlQueryParameterNames(query));
};

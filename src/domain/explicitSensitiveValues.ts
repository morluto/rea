import { toUSVString } from "node:util";

import { byteToHex } from "../kernel/byteToHex.js";

/**
 * HTTP fields whose values are transport credentials by protocol definition
 * (RFC 9110 authentication, RFC 6265 cookies), in lower case. Other headers
 * are ordinary evidence unless a caller declares them.
 */
export const TRANSPORT_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

export const isTransportCredentialHeader = (name: string): boolean =>
  TRANSPORT_CREDENTIAL_HEADERS.has(name.toLowerCase());

const declaredLiterals = (values: readonly string[]): readonly string[] =>
  [...new Set(values)].filter((literal) => literal !== "");

export const explicitValuesOccurIn = (
  value: string,
  sensitiveValues: readonly string[],
): boolean =>
  sensitiveValues.some((literal) => literal !== "" && value.includes(literal));

export const explicitUtf8Spellings = (
  sensitiveValues: readonly string[],
): readonly Buffer[] =>
  declaredLiterals(sensitiveValues).flatMap((value) => {
    const encoded = Buffer.from(value, "utf8");
    return encoded.toString("utf8") === value ? [encoded] : [];
  });

export type ExplicitValueSpan = Readonly<{ start: number; end: number }>;

export function* explicitValueSpans(
  value: string,
  sensitiveValues: readonly string[],
): Generator<ExplicitValueSpan, void, undefined> {
  const literals = declaredLiterals(sensitiveValues);
  const next = literals.map((literal) => value.indexOf(literal));
  let pending: ExplicitValueSpan | undefined;
  for (;;) {
    let selected = -1;
    for (let index = 0; index < literals.length; index += 1)
      if (next[index]! >= 0 && (selected < 0 || next[index]! < next[selected]!))
        selected = index;
    if (selected < 0) break;
    const start = next[selected]!;
    const end = start + literals[selected]!.length;
    next[selected] = value.indexOf(literals[selected]!, start + 1);
    if (pending !== undefined && start < pending.end)
      pending = { start: pending.start, end: Math.max(pending.end, end) };
    else {
      if (pending !== undefined) yield pending;
      pending = { start, end };
    }
  }
  if (pending !== undefined) yield pending;
}

export type ExplicitSpelling =
  | "uri-component"
  | "uri-query"
  | "uri-plus-space"
  | "form"
  | "json-escaped"
  | "hex"
  | "base64";

const base64Stable = (bytes: Buffer, offset: number): string => {
  const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(
    "base64",
  );
  return encoded.slice(
    Math.ceil((8 * offset) / 6),
    Math.floor((8 * (offset + bytes.length)) / 6),
  );
};

const whatwgQuery = (scalar: string): string => {
  let encoded = "";
  for (const byte of Buffer.from(scalar, "utf8")) {
    const char = String.fromCharCode(byte);
    encoded +=
      byte < 0x21 || byte > 0x7e || `"#'<>`.includes(char)
        ? `%${byteToHex(byte).toUpperCase()}`
        : char;
  }
  return encoded;
};

const spellingsOf = (value: string, spelling: ExplicitSpelling): string[] => {
  const scalar = toUSVString(value);
  switch (spelling) {
    case "uri-component":
      return [encodeURIComponent(scalar)];
    case "uri-query":
      return [
        encodeURIComponent(scalar).replace(/'/gu, "%27"),
        whatwgQuery(scalar),
      ];
    case "uri-plus-space":
      return [encodeURIComponent(scalar).replaceAll("%20", "+")];
    case "form":
      return [
        new URLSearchParams([["value", scalar]])
          .toString()
          .slice("value=".length),
      ];
    case "json-escaped":
      return [JSON.stringify(value).slice(1, -1)];
    case "hex": {
      const hex = Buffer.from(value, "utf8").toString("hex");
      return [hex, hex.toUpperCase()];
    }
    case "base64": {
      const bytes = Buffer.from(value, "utf8");
      const aligned = [0, 1, 2].map((offset) => base64Stable(bytes, offset));
      return [
        ...aligned,
        ...aligned.map((text) =>
          text.replaceAll("+", "-").replaceAll("/", "_"),
        ),
      ];
    }
  }
};

export const explicitTextSpellings = (
  value: string,
  spellings: readonly ExplicitSpelling[],
): readonly string[] => [
  ...new Set(
    spellings
      .flatMap((spelling) => spellingsOf(value, spelling))
      .filter((text) => text !== "" && text !== value),
  ),
];

export const browserQueryValueSpelling = (
  value: string,
): string | undefined => {
  const scalar = toUSVString(value);
  const stripped = scalar.replace(/[\t\n\r]/gu, "");
  return stripped === scalar || stripped === ""
    ? undefined
    : whatwgQuery(stripped);
};

export const explicitUtf16Spellings = (value: string): readonly Buffer[] => {
  const little = Buffer.from(value, "utf16le");
  return [little, Buffer.from(little).swap16()];
};

export const lowercasePercentEscapes = (value: string): string =>
  value.includes("%")
    ? value.replace(/%[0-9a-f]{2}/giu, (escape) => escape.toLowerCase())
    : value;

export type ExplicitRedactionOptions = Readonly<{
  replacement?: string;
  cutOff?: boolean;
}>;

export const redactExplicitText = (
  value: string,
  sensitiveValues: readonly string[],
  options: ExplicitRedactionOptions = {},
): string => {
  const literals = declaredLiterals(sensitiveValues);
  if (literals.length === 0) return value;
  const replacement =
    [
      ...(options.replacement === undefined ? [] : [options.replacement]),
      "[REDACTED]",
      "…",
      "",
    ].find((candidate) =>
      literals.every((literal) => !candidate.includes(literal)),
    ) ?? "";
  let result = "";
  let cursor = 0;
  for (const { start, end } of explicitValueSpans(value, literals)) {
    result += value.slice(cursor, start) + replacement;
    cursor = end;
  }
  result += value.slice(cursor);
  if (options.cutOff === true) {
    const tail = cutOffPrefixLength(result, literals);
    if (tail > 0)
      result = `${result.slice(0, result.length - tail)}${replacement}`;
  }
  return literals.some((literal) => result.includes(literal)) ? "" : result;
};

export const redactExplicitOutput = (
  output: Readonly<{ text: string; bytes: number; observedBytes: number }>,
  sensitiveValues: readonly string[],
  replacement?: string,
): string =>
  redactExplicitText(output.text, sensitiveValues, {
    cutOff: output.observedBytes > output.bytes,
    ...(replacement === undefined ? {} : { replacement }),
  });

const cutOffPrefixLength = (
  text: string,
  literals: readonly string[],
): number => {
  let longest = 0;
  for (const literal of literals)
    for (
      let length = Math.min(text.length, literal.length - 1);
      length > longest;
      length -= 1
    )
      if (text.endsWith(literal.slice(0, length))) {
        longest = length;
        break;
      }
  return longest;
};

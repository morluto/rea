import { z } from "zod";

import type { JsonValue } from "../jsonValue.js";
import { gunzip, isGzip } from "./gzipDocument.js";
import { decodeStateText, jsonStringChunks } from "./stateFormats.js";
import {
  explicitTextSpellings,
  explicitUtf16Spellings,
  lowercasePercentEscapes,
} from "../explicitSensitiveValues.js";

const UTF16LE_FATAL = new TextDecoder("utf-16le", { fatal: true });
const UTF16BE_FATAL = new TextDecoder("utf-16be", { fatal: true });
const UTF16LE_ESCAPE_MARKER = Buffer.from([0x5c, 0, 0x75, 0]);
const UTF16BE_ESCAPE_MARKER = Buffer.from([0, 0x5c, 0, 0x75]);

export const buildSecretHandleSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._\-]{0,62}$/u)
  .describe(
    "The handle of a secret: the name of a file the person wrote in REA's build-secrets folder. Lowercase letters, digits, dot, dash and underscore.",
  );

const MIN_SECRET_CHARACTERS = 8;
export const MAX_SECRET_CHARACTERS = 1024;
export const MAX_SETTING_CHARACTERS = 64 * 1024;
export const MAX_GUNZIPPED_BYTES = 64 * 1024 * 1024;

export interface KnownSecret {
  readonly handle: string;
  readonly value: string;
}

const secretPlaceholder = (handle: string): string => `<secret:${handle}>`;

export const isScannableSecret = (value: string): boolean =>
  [...value].length >= MIN_SECRET_CHARACTERS;

export const secretValueRefusal = (
  value: string,
  maxCharacters = MAX_SECRET_CHARACTERS,
  minCharacters = MIN_SECRET_CHARACTERS,
): string | undefined => {
  const characters = [...value].length;
  if (characters < minCharacters)
    return `it holds fewer than ${String(minCharacters)} characters, too few for REA to tell it from ordinary text when it checks the bundle`;
  if (characters > maxCharacters)
    return `it holds more than ${String(maxCharacters)} characters`;
  if (/\p{Cc}/u.test(value))
    return "it holds a control character, such as a line break inside it, which a keyboard does not type";
  return undefined;
};

const jsonEscaped = (text: string): string =>
  explicitTextSpellings(text, ["json-escaped"])[0] ?? text;
const xmlEscaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const textSpellings = (value: string): readonly string[] => {
  const escapedXml = xmlEscaped(value);
  const xml = [
    value,
    ...[escapedXml, escapedXml.replaceAll(">", "&gt;")].flatMap((text) => [
      text,
      text.replaceAll('"', "&quot;"),
    ]),
  ];
  const percent = explicitTextSpellings(value, [
    "uri-component",
    "uri-plus-space",
    "form",
  ]);
  return [
    ...new Set([
      ...xml,
      ...xml.map(jsonEscaped),
      ...xml.map((text) => jsonEscaped(jsonEscaped(text))),
      ...explicitTextSpellings(value, ["hex", "base64"]),
      ...percent,
      ...percent.map(lowercasePercentEscapes),
    ]),
  ];
};

const byteSpellings = (value: string): readonly Buffer[] => [
  ...textSpellings(value).map((text) => Buffer.from(text, "utf8")),
  ...explicitUtf16Spellings(value),
];

const nestedEscapes = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const holds = (bytes: Uint8Array, spellings: readonly Buffer[]): boolean => {
  const haystack = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  return spellings.some((spelling) => haystack.includes(spelling));
};

const jsonEscapedSecrets = (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
): Set<string> => {
  const found = new Set<string>();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  let text: string | undefined;
  if (buffer.includes(Buffer.from("\\u"))) text = decodeStateText(bytes);
  if (text === undefined) {
    const hasAligned = (marker: Buffer) => {
      for (
        let at = buffer.indexOf(marker);
        at !== -1;
        at = buffer.indexOf(marker, at + 1)
      )
        if (at % 2 === 0) return true;
      return false;
    };
    const decoder = hasAligned(UTF16LE_ESCAPE_MARKER)
      ? UTF16LE_FATAL
      : hasAligned(UTF16BE_ESCAPE_MARKER)
        ? UTF16BE_FATAL
        : undefined;
    if (decoder !== undefined) {
      try {
        text = decoder.decode(bytes);
      } catch {
        return found;
      }
    }
  }
  if (text === undefined) return found;
  const longest = secrets.reduce(
    (max, { value }) => Math.max(max, value.length),
    0,
  );
  let window = "";
  let nestedWindow = "";
  let pending = "";
  const scan = (chunk: string, nested: boolean) => {
    const joined = (nested ? nestedWindow : window) + chunk;
    for (const { handle, value } of secrets)
      if (!found.has(handle) && joined.includes(value)) found.add(handle);
    const tail = joined.slice(-Math.max(longest - 1, 0));
    if (nested) nestedWindow = tail;
    else window = tail;
  };
  const nested = (chunk: string, end: boolean) => {
    const source = pending + chunk;
    let at = 0;
    let decoded = "";
    while (at < source.length) {
      if (!end && source[at] === "\\" && source.length - at < 6) break;
      const escaped = source[at] === "\\" ? (source[at + 1] ?? "") : "";
      const mapped = nestedEscapes.get(escaped);
      if (mapped !== undefined) {
        decoded += mapped;
        at += 2;
      } else if (
        escaped === "u" &&
        /^[0-9a-fA-F]{4}$/u.test(source.slice(at + 2, at + 6))
      ) {
        decoded += String.fromCharCode(
          Number.parseInt(source.slice(at + 2, at + 6), 16),
        );
        at += 6;
      } else decoded += source[at++] ?? "";
    }
    pending = source.slice(at);
    scan(decoded, true);
  };
  for (const chunk of jsonStringChunks(text, Math.max(8192, longest))) {
    if (chunk.first) {
      nested("", true);
      window = "";
      nestedWindow = "";
      pending = "";
    }
    scan(chunk.text, false);
    nested(chunk.text, false);
  }
  nested("", true);
  return found;
};

export type GzipInside = ReturnType<typeof gunzip> | undefined;

export const gzipInside = (bytes: Uint8Array): GzipInside =>
  isGzip(bytes) ? gunzip(bytes, MAX_GUNZIPPED_BYTES) : undefined;

export const secretsIn = (
  bytes: Uint8Array,
  secrets: readonly KnownSecret[],
  inner?: GzipInside,
): string[] => {
  const scanned = secrets.filter(({ value }) => isScannableSecret(value));
  if (scanned.length === 0) return [];
  const inside = inner ?? gzipInside(bytes);
  const json = jsonEscapedSecrets(bytes, scanned);
  if (inside?.ok === true)
    for (const handle of jsonEscapedSecrets(inside.value, scanned))
      json.add(handle);
  return scanned.flatMap(({ handle, value }) => {
    const spellings = byteSpellings(value);
    return json.has(handle) ||
      holds(bytes, spellings) ||
      (inside?.ok === true && holds(inside.value, spellings))
      ? [handle]
      : [];
  });
};

export const isUncheckedGzip = (
  bytes: Uint8Array,
  inner: GzipInside = gzipInside(bytes),
): boolean => inner?.ok === false && inner.error === "too_large";

const secretSpellings = (
  secrets: readonly KnownSecret[],
): readonly { readonly handle: string; readonly spelling: string }[] =>
  secrets
    .filter(({ value }) => isScannableSecret(value))
    .flatMap(({ handle, value }) =>
      textSpellings(value).map((spelling) => ({ handle, spelling })),
    )
    .sort((left, right) => right.spelling.length - left.spelling.length);

const applySecretSpellings = (
  text: string,
  spellings: readonly { readonly handle: string; readonly spelling: string }[],
): string =>
  spellings.reduce(
    (redacted, { handle, spelling }) =>
      redacted.replaceAll(spelling, secretPlaceholder(handle)),
    text,
  );

export const redactSecrets = (
  text: string,
  secrets: readonly KnownSecret[],
): string => applySecretSpellings(text, secretSpellings(secrets));

export const redactSecretsInJson = (
  value: JsonValue,
  secrets: readonly KnownSecret[],
): JsonValue => {
  const spellings = secretSpellings(secrets);
  if (spellings.length === 0) return value;
  const redact = (item: JsonValue): JsonValue => {
    if (typeof item === "string") return applySecretSpellings(item, spellings);
    if (Array.isArray(item)) return item.map(redact);
    if (item === null || typeof item !== "object") return item;
    return Object.fromEntries(
      Object.entries(item).map(([name, member]) => [
        applySecretSpellings(name, spellings),
        redact(member),
      ]),
    );
  };
  return redact(value);
};

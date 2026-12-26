import { createHash } from "node:crypto";
import { splitsSurrogatePair } from "../../kernel/hasUnpairedSurrogate.js";
import { isWordCharacter } from "../wordCharacter.js";
import type { JsonValue } from "../jsonValue.js";
import { readRecordedDateTime } from "../offsetDateTime.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";

/** How a recorded clock value is spelled: ISO-8601 with its separator, fraction digits and zone, or an epoch number. */
export type ClockFormat =
  | {
      readonly kind: "iso";
      readonly separator: "T" | " ";
      readonly fraction: number;
      readonly zone: string;
      readonly trimmed?: true;
    }
  | { readonly kind: "epoch"; readonly unit: "s" | "ms" };

export interface ClockReading {
  readonly ms: number;
  readonly subMillisecond: number;
  readonly format: ClockFormat;
  readonly fixedWidth: boolean;
}

const MINUTE_MS = 60_000;

const zoneMinutes = (zone: string): number | undefined => {
  if (zone === "" || zone === "Z") return 0;
  if (!/^[+-]\d{2}:?\d{2}$/u.test(zone)) return undefined;
  const digits = zone.slice(1).replace(":", "");
  const hours = Number(digits.slice(0, 2));
  const remainder = Number(digits.slice(2, 4));
  if (hours > 23 || remainder > 59) return undefined;
  const minutes = hours * 60 + remainder;
  return zone.startsWith("-") ? -minutes : minutes;
};

/** Whether a stored ISO clock format has a supported RFC 3339 offset suffix. */
export const isClockZone = (zone: string): boolean =>
  zoneMinutes(zone) !== undefined;

export const zoneMinutesForFormat = (zone: string): number => {
  const minutes = zoneMinutes(zone);
  if (minutes === undefined)
    throw new TypeError(`Invalid clock zone in a derived format: ${zone}`);
  return minutes;
};

/** The instant of an ISO-8601 date-time and how it is spelled, or undefined when it is not one. */
const readIsoClock = (value: string): ClockReading | undefined => {
  const reading = readRecordedDateTime(value);
  if (
    reading === undefined ||
    !reading.spelling.secondsPresent ||
    reading.spelling.fractionDigits > 9
  )
    return undefined;
  const { instant, spelling } = reading;
  return {
    ms:
      instant.epochSecond * 1000 + Number(`${instant.fraction}000`.slice(0, 3)),
    subMillisecond: Number(instant.fraction.padEnd(9, "0").slice(3)),
    format: {
      kind: "iso",
      separator: spelling.separator,
      fraction: spelling.fractionDigits,
      zone: spelling.zone,
    },
    fixedWidth: spelling.fractionDigits > instant.fraction.length,
  };
};

/** The instant a clock value names and its format: an ISO-8601 date-time, or epoch seconds or milliseconds. */
export const readClock = (
  value: JsonValue | undefined,
): ClockReading | undefined => {
  if (typeof value === "string") return readIsoClock(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    return undefined;
  const seconds = value >= 1e9 && value < 1e10;
  if (!seconds && (value < 1e12 || value >= 1e13)) return undefined;
  return {
    ms: seconds ? value * 1000 : value,
    subMillisecond: 0,
    format: { kind: "epoch", unit: seconds ? "s" : "ms" },
    fixedWidth: true,
  };
};

const pad = (value: number, width: number): string =>
  String(value).padStart(width, "0");

/** An ISO-8601 date-time from the UTC fields of `at`, with fraction digits and a zone suffix. */
const isoText = (
  at: Date,
  separator: string,
  digits: string,
  zone: string,
): string | undefined => {
  const year = at.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) return undefined;
  return `${pad(year, 4)}-${pad(at.getUTCMonth() + 1, 2)}-${pad(at.getUTCDate(), 2)}${separator}${pad(at.getUTCHours(), 2)}:${pad(at.getUTCMinutes(), 2)}:${pad(at.getUTCSeconds(), 2)}${digits === "" ? "" : `.${digits}`}${zone}`;
};

export const formatClock = (
  ms: number,
  format: ClockFormat,
  subMillisecond = 0,
): JsonValue | undefined => {
  if (format.kind === "epoch")
    return format.unit === "s" ? Math.floor(ms / 1000) : ms;
  const at = new Date(ms + zoneMinutesForFormat(format.zone) * MINUTE_MS);
  const digits =
    `${pad(at.getUTCMilliseconds(), 3)}${pad(subMillisecond, 6)}`.slice(
      0,
      format.fraction,
    );
  return isoText(
    at,
    format.separator,
    format.trimmed === true ? digits.replace(/0+$/u, "") : digits,
    format.zone,
  );
};

export const respellClock = (
  value: JsonValue,
  format: ClockFormat,
): JsonValue => {
  const clock = readClock(value);
  if (clock === undefined) return value;
  if (format.kind === "epoch") return formatClock(clock.ms, format) ?? value;
  const sourceFraction =
    clock.format.kind === "iso"
      ? clock.format.fraction
      : pad(clock.ms % 1000, 3).replace(/0+$/u, "").length;
  return (
    formatClock(
      clock.ms,
      { ...format, fraction: Math.max(format.fraction, sourceFraction) },
      clock.subMillisecond,
    ) ?? value
  );
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const isUuid = (value: JsonValue | undefined): value is string =>
  typeof value === "string" && UUID.test(value);

const GENERATED_INTEGER_DIGITS = 10;

export const generatedIntegerDigits = (
  value: JsonValue | undefined,
): string | undefined => {
  const digits =
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? String(value)
      : typeof value === "string" && /^[1-9]\d*$/u.test(value)
        ? value
        : undefined;
  return digits !== undefined &&
    digits.length >= GENERATED_INTEGER_DIGITS &&
    digits.length <= 20
    ? digits
    : undefined;
};

export const sortedStrings = (
  sent: JsonValue | undefined,
): string[] | undefined => {
  if (
    !Array.isArray(sent) ||
    !sent.every((item) => typeof item === "string") ||
    new Set(sent).size < 2
  )
    return undefined;
  const sorted = (sent as string[]).toSorted(compareUnicodeCodePoints);
  return sorted.some((item, index) => item !== sent[index])
    ? sorted
    : undefined;
};

export const echoed = (
  rule: { readonly sorted?: true },
  sent: JsonValue,
): JsonValue => (rule.sorted === true ? (sortedStrings(sent) ?? sent) : sent);

export const likeGeneratedInteger = (
  value: JsonValue | undefined,
  exemplar: JsonValue | undefined,
): boolean => {
  const digits = generatedIntegerDigits(value);
  return (
    digits !== undefined &&
    typeof value === typeof exemplar &&
    digits.length === generatedIntegerDigits(exemplar)?.length
  );
};

export const integerOf = (value: JsonValue | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : typeof value === "string" && /^\d{1,15}$/u.test(value)
      ? Number(value)
      : undefined;

export const nextSequence = (
  held: number | undefined,
  taken: number | undefined,
): number =>
  taken === undefined ? (held ?? 1) : Math.max(held ?? taken + 1, taken + 1);

export const startedSequence = (
  held: number | undefined,
  start: number | undefined,
): number | undefined =>
  start === undefined ? held : Math.max(held ?? start, start);

export const spelledLike = (exemplar: JsonValue, value: number): JsonValue => {
  if (typeof exemplar !== "string") return value;
  if (maskedCount(exemplar) !== undefined) return fillMask(exemplar, value);
  const digits = String(value);
  return /^0\d+$/u.test(exemplar)
    ? digits.padStart(exemplar.length, "0")
    : digits;
};

const MASKED_DIGITS = /^\d{2,}(?:-\d{2,})+$/u;

const maskedCount = (value: JsonValue | undefined): number | undefined => {
  if (typeof value !== "string" || !MASKED_DIGITS.test(value)) return undefined;
  const groups = value.split("-");
  if (groups.some((group) => group.length !== groups[0]!.length))
    return undefined;
  const digits = groups.join("");
  return digits.length <= 15 ? Number(digits) : undefined;
};

const outgrownMask = (
  value: JsonValue | undefined,
  exemplar: JsonValue | undefined,
): number | undefined => {
  if (typeof value !== "string" || maskedCount(exemplar) === undefined)
    return undefined;
  const digits = value.replaceAll("-", "");
  if (!/^\d{1,15}$/u.test(digits)) return undefined;
  const count = Number(digits);
  return fillMask(exemplar as string, count) === value ? count : undefined;
};

export const sequenceNumber = (
  value: JsonValue | undefined,
  exemplar?: JsonValue,
): number | undefined =>
  integerOf(value) ?? maskedCount(value) ?? outgrownMask(value, exemplar);

const fillMask = (mask: string, value: number): string => {
  const padded = String(value).padStart(mask.replace(/\D/gu, "").length, "0");
  let next = padded.length - 1;
  let out = "";
  for (let at = mask.length - 1; at >= 0; at -= 1) {
    const character = mask[at]!;
    if (/\d/u.test(character)) {
      out = padded[next]! + out;
      next -= 1;
    } else out = character + out;
  }
  return padded.slice(0, next + 1) + out;
};

export type Ampersand = "and";

export const slugOf = (text: string, ampersand?: Ampersand): string =>
  (ampersand === "and" ? text.replaceAll("&", " and ") : text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");

export const slugSpellings = (
  text: string,
): readonly { readonly slug: string; readonly ampersand?: Ampersand }[] =>
  text.includes("&")
    ? [{ slug: slugOf(text) }, { slug: slugOf(text, "and"), ampersand: "and" }]
    : [{ slug: slugOf(text) }];

/** Source offsets stay UTF-16, while delimiter classification reads complete code points. */
const previousCharacter = (text: string, at: number): string | undefined => {
  if (at === 0) return undefined;
  if (splitsSurrogatePair(text, at - 1)) return text.slice(at - 2, at);
  return text[at - 1];
};

const nextCharacter = (text: string, at: number): string | undefined => {
  const point = text.codePointAt(at);
  return point === undefined ? undefined : String.fromCodePoint(point);
};

export const joinsBefore = (text: string, at: number): boolean =>
  isWordCharacter(previousCharacter(text, at));

export const joinsAfter = (text: string, at: number): boolean =>
  isWordCharacter(nextCharacter(text, at));

export const delimitedOffsets = (text: string, token: string): number[] => {
  const offsets: number[] = [];
  if (token.length === 0) return offsets;
  let at = text.indexOf(token);
  while (at >= 0) {
    const delimited =
      !joinsBefore(text, at) && !joinsAfter(text, at + token.length);
    if (delimited) offsets.push(at);
    at = text.indexOf(token, at + (delimited ? token.length : 1));
  }
  return offsets;
};

export const replaceDelimited = (
  text: string,
  token: string,
  replacement: string,
): string => {
  let result = "";
  let from = 0;
  for (const at of delimitedOffsets(text, token)) {
    result += text.slice(from, at) + replacement;
    from = at + token.length;
  }
  return result + text.slice(from);
};

export const someJsonScalar = (
  value: JsonValue | undefined,
  test: (scalar: string | number | boolean | null) => boolean,
  testKey?: (key: string) => boolean,
): boolean => {
  const pending: JsonValue[] = value === undefined ? [] : [value];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === "object" && next !== null) {
      if (testKey && !Array.isArray(next) && Object.keys(next).some(testKey))
        return true;
      for (const child of Array.isArray(next) ? next : Object.values(next))
        pending.push(child);
    } else if (test(next)) return true;
  }
  return false;
};

export const containsDelimited = (value: JsonValue, token: string): boolean =>
  someJsonScalar(
    value,
    (scalar) =>
      typeof scalar === "string" && delimitedOffsets(scalar, token).length > 0,
  );

export const containsNumber = (value: JsonValue, digits: string): boolean =>
  someJsonScalar(
    value,
    (scalar) => typeof scalar === "number" && String(scalar) === digits,
  );

const seededBytes = (seed: string, length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  for (let block = 0; block * 32 < length; block += 1) {
    const digest = createHash("sha256")
      .update(`${seed}#${String(block)}`)
      .digest();
    bytes.set(
      digest.subarray(0, Math.min(32, length - block * 32)),
      block * 32,
    );
  }
  return bytes;
};

export const seededUuid = (seed: string, exemplar: string): string => {
  const bytes = seededBytes(seed, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return exemplar === exemplar.toUpperCase() && /[A-F]/u.test(exemplar)
    ? uuid.toUpperCase()
    : uuid;
};

const DIGITS = "0123456789";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();

const tokenAlphabet = (exemplar: string): string => {
  if (/^[0-9a-f]+$/u.test(exemplar) && /[0-9]/u.test(exemplar))
    return `${DIGITS}abcdef`;
  if (/^[0-9A-F]+$/u.test(exemplar) && /[0-9]/u.test(exemplar))
    return `${DIGITS}ABCDEF`;
  const alphabet =
    (/[0-9]/u.test(exemplar) ? DIGITS : "") +
    (/[a-z]/u.test(exemplar) ? LOWER : "") +
    (/[A-Z]/u.test(exemplar) ? UPPER : "");
  return alphabet === "" ? LOWER : alphabet;
};

export const seededLike = (
  seed: string,
  exemplar: JsonValue,
  uuid = false,
): string =>
  uuid || isUuid(exemplar)
    ? seededUuid(seed, String(exemplar))
    : seededToken(seed, String(exemplar));

export const seededInteger = (seed: string, exemplar: JsonValue): JsonValue => {
  const length = String(exemplar).length;
  const bytes = seededBytes(seed, length);
  const leading = typeof exemplar === "number" && length >= 16 ? 8 : 9;
  const digits = [...bytes]
    .map((byte, index) =>
      String(index === 0 ? 1 + (byte % leading) : byte % 10),
    )
    .join("");
  return typeof exemplar === "number" ? Number(digits) : digits;
};

export const seededToken = (seed: string, exemplar: string): string => {
  const alphabet = tokenAlphabet(exemplar);
  const bytes = seededBytes(seed, exemplar.length);
  return [...exemplar]
    .map((character, index) =>
      /[0-9A-Za-z]/u.test(character)
        ? alphabet[bytes[index]! % alphabet.length]!
        : character,
    )
    .join("");
};

import type { JsonValue } from "../jsonValue.js";
import {
  readClock,
  zoneMinutesForFormat,
  type ClockFormat,
  type ClockReading,
} from "./environmentStateWriteValues.js";

const MINUTE_MS = 60_000;

const pad = (value: number, width: number): string =>
  String(value).padStart(width, "0");

export const matchesClockFormat = (
  format: ClockFormat,
  reading: ClockReading | undefined,
): boolean => {
  if (reading === undefined) return false;
  const spelled = reading.format;
  if (format.kind === "epoch")
    return spelled.kind === "epoch" && spelled.unit === format.unit;
  return (
    spelled.kind === "iso" &&
    spelled.separator === format.separator &&
    spelled.zone === format.zone &&
    (format.trimmed === true
      ? !reading.fixedWidth && spelled.fraction <= format.fraction
      : spelled.fraction === format.fraction)
  );
};

const widenedTrimmedFormat = (
  format: Extract<ClockFormat, { kind: "iso" }>,
  fraction: number,
): ClockFormat => ({
  ...format,
  fraction: Math.max(format.fraction, fraction),
  trimmed: true,
});

export const fittedClockFormat = (
  format: ClockFormat,
  value: JsonValue | undefined,
  exemplar: JsonValue | undefined,
): ClockFormat | undefined => {
  const reading = readClock(value);
  if (reading === undefined) return undefined;
  if (matchesClockFormat(format, reading)) return format;
  const spelled = reading.format;
  if (
    format.kind !== "iso" ||
    spelled.kind !== "iso" ||
    spelled.separator !== format.separator ||
    spelled.zone !== format.zone ||
    reading.fixedWidth
  )
    return undefined;
  if (format.trimmed === true) return { ...format, fraction: spelled.fraction };
  return readClock(exemplar)?.fixedWidth === false
    ? widenedTrimmedFormat(format, spelled.fraction)
    : undefined;
};

export const showsFixedWidth = (
  format: ClockFormat,
  value: JsonValue | undefined,
): boolean => {
  const reading = readClock(value);
  return (
    reading !== undefined &&
    reading.fixedWidth &&
    format.kind === "iso" &&
    reading.format.kind === "iso" &&
    reading.format.separator === format.separator &&
    reading.format.zone === format.zone
  );
};

export const noteFixedWidths = (
  seen: Map<string, JsonValue>,
  fields: Readonly<Record<string, JsonValue>>,
): void => {
  for (const [field, value] of Object.entries(fields)) {
    const reading = readClock(value);
    if (
      reading?.fixedWidth === true &&
      reading.format.kind === "iso" &&
      !seen.has(field)
    )
      seen.set(field, value);
  }
};

export const trimmedLike = (
  format: ClockFormat,
  trimmed: ClockFormat,
  value: JsonValue | undefined,
): ClockFormat => {
  const reading = readClock(value);
  return format.kind === "iso" &&
    trimmed.kind === "iso" &&
    trimmed.trimmed === true &&
    format.trimmed !== true &&
    format.separator === trimmed.separator &&
    format.zone === trimmed.zone &&
    reading !== undefined &&
    !reading.fixedWidth
    ? widenedTrimmedFormat(format, trimmed.fraction)
    : format;
};

export type ClockPattern =
  | "YYYYMMDDhhmmss"
  | "YYYYMMDD"
  | "YYYY-MM-DD"
  | "YYYY/MM/DD";

export const CLOCK_PATTERNS: readonly ClockPattern[] = [
  "YYYYMMDDhhmmss",
  "YYYYMMDD",
  "YYYY-MM-DD",
  "YYYY/MM/DD",
];

export const clockDigits = (
  value: JsonValue | undefined,
  pattern: ClockPattern,
): string | undefined => {
  const clock = readClock(value);
  if (clock === undefined) return undefined;
  const zone =
    clock.format.kind === "iso" ? zoneMinutesForFormat(clock.format.zone) : 0;
  const at = new Date(clock.ms + zone * MINUTE_MS);
  const year = at.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) return undefined;
  const [y, m, d] = [
    pad(year, 4),
    pad(at.getUTCMonth() + 1, 2),
    pad(at.getUTCDate(), 2),
  ];
  switch (pattern) {
    case "YYYYMMDDhhmmss":
      return `${y}${m}${d}${pad(at.getUTCHours(), 2)}${pad(at.getUTCMinutes(), 2)}${pad(at.getUTCSeconds(), 2)}`;
    case "YYYYMMDD":
      return `${y}${m}${d}`;
    case "YYYY-MM-DD":
      return `${y}-${m}-${d}`;
    case "YYYY/MM/DD":
      return `${y}/${m}/${d}`;
  }
};

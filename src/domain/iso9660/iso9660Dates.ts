/**
 * ISO 9660 dates. Directory records use a 7-byte binary form; volume
 * descriptors use sixteen ASCII digits. Both end with a signed offset from
 * UTC in 15-minute units. Unrecorded or out-of-range dates are `null`.
 */

import { readUint32At } from "../binaryContainer.js";
import { isGregorianCalendarDay } from "../gregorianCalendar.js";

interface Clock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const pad = (value: number): string => String(value).padStart(2, "0");

const utcOffset = (quarterHours: number): string | null => {
  if (quarterHours < -48 || quarterHours > 52) return null;
  const minutes = Math.abs(quarterHours) * 15;
  return `${quarterHours < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
};

const formatDate = (
  { year, month, day, hour, minute, second }: Clock,
  quarterHours: number,
  fraction = "",
): string | null => {
  const offset = utcOffset(quarterHours);
  if (
    offset === null ||
    !isGregorianCalendarDay(year, month, day) ||
    !(hour <= 23 && minute <= 59 && second <= 59)
  )
    return null;
  return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${offset}`;
};

const signedByte = (bytes: Uint8Array, at: number): number => {
  const value = bytes[at] ?? 0;
  return value > 0x7f ? value - 0x100 : value;
};

const recordingClockAt = (bytes: Uint8Array, at: number): Clock => ({
  year: 1900 + (bytes[at] ?? 0),
  month: bytes[at + 1] ?? 0,
  day: bytes[at + 2] ?? 0,
  hour: bytes[at + 3] ?? 0,
  minute: bytes[at + 4] ?? 0,
  second: bytes[at + 5] ?? 0,
});

export const decodeIso9660RecordDate = (
  bytes: Uint8Array,
  at: number,
): string | null =>
  formatDate(
    recordingClockAt(bytes.subarray(at, at + 6), 0),
    signedByte(bytes, at + 6),
  );

export const createIso9660RecordingDateReader = (
  bytes: Buffer,
): ((at: number) => string | null) => {
  let firstFour: number | undefined;
  let lastFour: number | undefined;
  let date: string | null = null;
  return (at) => {
    const start = readUint32At(bytes, at, true);
    const end = readUint32At(bytes, at + 3, true);
    if (start !== firstFour || end !== lastFour) {
      date = formatDate(recordingClockAt(bytes, at), signedByte(bytes, at + 6));
      firstFour = start;
      lastFour = end;
    }
    return date;
  };
};

export const decodeIso9660VolumeDate = (
  bytes: Uint8Array,
  at: number,
): string | null => {
  const digits = Buffer.from(bytes.subarray(at, at + 16)).toString("latin1");
  if (!/^\d{16}$/u.test(digits)) return null;
  const field = (start: number): string => digits.slice(start, start + 2);
  const clock = {
    year: Number(digits.slice(0, 4)),
    month: Number(field(4)),
    day: Number(field(6)),
    hour: Number(field(8)),
    minute: Number(field(10)),
    second: Number(field(12)),
  };
  return formatDate(clock, signedByte(bytes, at + 16), `.${field(14)}`);
};

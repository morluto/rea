import type { BinaryReader } from "../binaryContainer.js";
import type { PerfData, PerfEvent } from "./perfData.js";

const RECORD_HEADER_BYTES = 8;
const RECORD_LOST = 2;
const RECORD_SAMPLE = 9;
const RECORD_LOST_SAMPLES = 13;
const RECORD_HEADER_TRACING_DATA = 66;
const RECORD_HEADER_BUILD_ID = 67;
const BUILD_ID_FILENAME_OFFSET = 36;
const LEGACY_BUILD_ID_FILENAME_ALIGNMENT = 64;
const RECORD_AUXTRACE = 71;
const RECORD_HEADER_FEATURE = 80;
const RECORD_FINISHED_INIT = 82;
const SAMPLE_IP = 1;
const SAMPLE_TID = 2;
const SAMPLE_TIME = 4;
const SAMPLE_IDENTIFIER = 1 << 16;

const timeOffset = ({ sample_type: mask }: PerfEvent) => {
  if (mask === null) return undefined;
  if (!(mask & SAMPLE_TIME)) return null;
  return (
    RECORD_HEADER_BYTES +
    (mask & SAMPLE_IDENTIFIER ? 8 : 0) +
    (mask & SAMPLE_IP ? 8 : 0) +
    (mask & SAMPLE_TID ? 8 : 0)
  );
};

const sharedTimeOffset = (events: readonly PerfEvent[]) => {
  const first = events[0];
  if (!first) return undefined;
  const offset = timeOffset(first);
  return events.every((event) => timeOffset(event) === offset)
    ? offset
    : undefined;
};

const supportedFrame = (type: number) =>
  (type >= 1 && type <= 21) ||
  (type >= 65 && type <= RECORD_HEADER_FEATURE) ||
  type === RECORD_FINISHED_INIT;

const frameMinimum = (type: number, offset: number | null | undefined) => {
  switch (type) {
    case RECORD_LOST:
      return 24;
    case RECORD_LOST_SAMPLES:
      return 16;
    case RECORD_SAMPLE:
      return offset == null ? RECORD_HEADER_BYTES : offset + 8;
    case RECORD_AUXTRACE:
      return 48;
    case RECORD_HEADER_TRACING_DATA:
      return 12;
    case RECORD_HEADER_BUILD_ID:
      return BUILD_ID_FILENAME_OFFSET + 1;
    default:
      return RECORD_HEADER_BYTES;
  }
};

export const readPerfRecords = (
  read: BinaryReader,
  section: Extract<PerfData["data_section"], { within_file: true }>,
  events: readonly PerfEvent[],
  report: (
    code: PerfData["diagnostics"][number]["code"],
    message: string,
  ) => void,
): NonNullable<PerfData["record_summary"]> => {
  const offset = sharedTimeOffset(events);
  const end = section.offset + section.size;
  let cursor = section.offset;
  let records = 0;
  let samples = 0;
  let timed = 0;
  let min: bigint | undefined;
  let max: bigint | undefined;
  let lostRecords = 0n;
  let lostSamples = 0n;
  const truncated = () => {
    report(
      "truncated-record",
      `Incomplete record at byte ${cursor}. Counts cover the preceding records only.`,
    );
    return null;
  };
  const frameEnd = (type: number) => {
    const size = read.u16(cursor + 6);
    const supported = supportedFrame(type);
    const legacyBuildIdSize =
      type === RECORD_HEADER_BUILD_ID &&
      size >= BUILD_ID_FILENAME_OFFSET + LEGACY_BUILD_ID_FILENAME_ALIGNMENT &&
      (size - BUILD_ID_FILENAME_OFFSET) % LEGACY_BUILD_ID_FILENAME_ALIGNMENT ===
        0;
    const unaligned =
      supported &&
      size % 8 !== 0 &&
      type !== RECORD_HEADER_TRACING_DATA &&
      type !== RECORD_HEADER_FEATURE &&
      !legacyBuildIdSize;
    if (size < RECORD_HEADER_BYTES || unaligned) {
      report(
        "invalid-record-size",
        `Invalid ${size}-byte frame for record type ${type} at byte ${cursor}.`,
      );
      return null;
    }
    if (!supported) {
      report(
        "unsupported-record",
        `Stopped before unsupported record type ${type} at byte ${cursor}.`,
      );
      return null;
    }
    const next = cursor + size;
    if (next > end || size < frameMinimum(type, offset)) return truncated();
    if (type !== RECORD_AUXTRACE && type !== RECORD_HEADER_TRACING_DATA)
      return next;
    const extra =
      type === RECORD_AUXTRACE
        ? read.word(cursor + 8, 64)
        : BigInt(read.u32(cursor + 8));
    return extra > BigInt(end - next) ? truncated() : next + Number(extra);
  };
  while (cursor < end) {
    if (end - cursor < RECORD_HEADER_BYTES) {
      truncated();
      break;
    }
    const type = read.u32(cursor);
    const next = frameEnd(type);
    if (next === null) break;
    if (type === RECORD_SAMPLE) {
      if (offset === undefined && samples === 0) {
        report(
          "unknown-sample-layout",
          "Event declarations are incomplete or disagree on the sample time field. Sample counts omit timestamps.",
        );
      } else if (offset != null) {
        const time = read.word(cursor + offset, 64);
        if (min === undefined || time < min) min = time;
        if (max === undefined || time > max) max = time;
        timed++;
      }
      samples++;
    } else if (type === RECORD_LOST) {
      lostRecords += read.word(cursor + 16, 64);
    } else if (type === RECORD_LOST_SAMPLES) {
      lostSamples += read.word(cursor + 8, 64);
    }
    records++;
    cursor = next;
  }
  return {
    records,
    samples,
    samples_with_time: timed,
    min_time: min?.toString() ?? null,
    max_time: max?.toString() ?? null,
    lost_records: lostRecords.toString(),
    lost_samples: lostSamples.toString(),
    bytes_scanned: cursor - section.offset,
  };
};

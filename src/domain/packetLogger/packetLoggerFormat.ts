import { BinaryReader } from "../binaryContainer.js";

export const PACKETLOGGER_HEADER_BYTES = 12;
export const PACKETLOGGER_MIN_RECORD_LEN = 8;
export const PACKETLOGGER_MIN_TYPED_RECORD_LEN = 9;
export const PACKETLOGGER_MAX_RECORD_LEN = 65_535;
export const PACKETLOGGER_MAX_USECS = 999_999;
export const PACKETLOGGER_MIN_PLAUSIBLE_EPOCH_SECONDS = 946_684_800;
export const PACKETLOGGER_MAX_PLAUSIBLE_EPOCH_SECONDS = 4_102_444_800;
export const PACKETLOGGER_PROBE_RECORDS = 5;

export const PACKETLOGGER_PACKET_TYPES = [
  "hci-command",
  "hci-event",
  "acl-tx",
  "acl-rx",
  "sco-tx",
  "sco-rx",
  "lmp-tx",
  "lmp-rx",
  "syslog",
  "kernel",
  "kernel-debug",
  "error",
  "power",
  "note",
  "config",
  "new-controller",
  "unknown",
] as const;

export type PacketLoggerPacketType = (typeof PACKETLOGGER_PACKET_TYPES)[number];

export const PACKETLOGGER_DIRECTIONS = [
  "host-to-controller",
  "controller-to-host",
  "meta",
  "unknown",
] as const;

export type PacketLoggerDirection = (typeof PACKETLOGGER_DIRECTIONS)[number];

export type PacketLoggerByteOrder = "big-endian" | "little-endian";

interface PacketTypeDescriptor {
  readonly type: Exclude<PacketLoggerPacketType, "unknown">;
  readonly direction: Exclude<PacketLoggerDirection, "unknown">;
}

const KNOWN_PACKET_TYPES: ReadonlyMap<number, PacketTypeDescriptor> = new Map([
  [0x00, { type: "hci-command", direction: "host-to-controller" }],
  [0x01, { type: "hci-event", direction: "controller-to-host" }],
  [0x02, { type: "acl-tx", direction: "host-to-controller" }],
  [0x03, { type: "acl-rx", direction: "controller-to-host" }],
  [0x08, { type: "sco-tx", direction: "host-to-controller" }],
  [0x09, { type: "sco-rx", direction: "controller-to-host" }],
  [0x0a, { type: "lmp-tx", direction: "host-to-controller" }],
  [0x0b, { type: "lmp-rx", direction: "controller-to-host" }],
  [0xf7, { type: "syslog", direction: "meta" }],
  [0xf8, { type: "kernel", direction: "meta" }],
  [0xf9, { type: "kernel-debug", direction: "meta" }],
  [0xfa, { type: "error", direction: "meta" }],
  [0xfb, { type: "power", direction: "meta" }],
  [0xfc, { type: "note", direction: "meta" }],
  [0xfd, { type: "config", direction: "meta" }],
  [0xfe, { type: "new-controller", direction: "meta" }],
]);

export const isKnownPacketLoggerType = (code: number): boolean =>
  KNOWN_PACKET_TYPES.has(code);

export const describePacketLoggerType = (
  code: number,
): {
  readonly type: PacketLoggerPacketType;
  readonly direction: PacketLoggerDirection;
} => KNOWN_PACKET_TYPES.get(code) ?? { type: "unknown", direction: "unknown" };

const isPlausibleTimestamp = (seconds: number): boolean =>
  seconds >= PACKETLOGGER_MIN_PLAUSIBLE_EPOCH_SECONDS &&
  seconds <= PACKETLOGGER_MAX_PLAUSIBLE_EPOCH_SECONDS;

const hasConsistentSingleRecordPayload = (
  reader: BinaryReader,
  typeCode: number,
  payloadStart: number,
  payloadBytes: number,
): boolean => {
  if (typeCode === 0x00)
    return (
      payloadBytes >= 3 && reader.u8(payloadStart + 2) === payloadBytes - 3
    );
  if (typeCode === 0x01)
    return (
      payloadBytes >= 2 && reader.u8(payloadStart + 1) === payloadBytes - 2
    );
  if (typeCode === 0x02 || typeCode === 0x03) {
    if (payloadBytes < 4) return false;
    const le = new BinaryReader(reader.bytes, true, "packetlogger");
    return le.u16(payloadStart + 2) === payloadBytes - 4;
  }
  return payloadBytes >= 1;
};

interface ProbeSummary {
  readonly completeRecords: number;
  readonly validPrefix: boolean;
  readonly firstRecordValid: boolean;
  readonly firstSeconds: number;
  readonly firstLength: number;
  readonly firstType: number | null;
  readonly exactSingleRecord: boolean;
  readonly singleRecordStructurallyValid: boolean;
}

const toBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const probeByteOrder = (
  bytes: Uint8Array,
  fileSize: number,
  littleEndian: boolean,
): ProbeSummary => {
  const reader = new BinaryReader(
    toBuffer(bytes),
    littleEndian,
    "packetlogger",
  );
  let offset = 0;
  let completeRecords = 0;
  let firstRecordValid = false;
  let firstSeconds = 0;
  let firstLength = 0;
  let firstType: number | null = null;
  let singleRecordStructurallyValid = false;

  while (
    completeRecords < PACKETLOGGER_PROBE_RECORDS &&
    offset + PACKETLOGGER_HEADER_BYTES <= bytes.length
  ) {
    const length = reader.u32(offset);
    const seconds = reader.u32(offset + 4);
    const usecs = reader.u32(offset + 8);
    if (
      length < PACKETLOGGER_MIN_RECORD_LEN ||
      length > PACKETLOGGER_MAX_RECORD_LEN ||
      usecs > PACKETLOGGER_MAX_USECS
    ) {
      return {
        completeRecords,
        validPrefix: false,
        firstRecordValid,
        firstSeconds,
        firstLength,
        firstType,
        exactSingleRecord: false,
        singleRecordStructurallyValid: false,
      };
    }
    const recordEnd = offset + 4 + length;
    let typeCode: number | null = null;
    if (length >= PACKETLOGGER_MIN_TYPED_RECORD_LEN) {
      if (offset + PACKETLOGGER_HEADER_BYTES >= bytes.length) {
        return {
          completeRecords,
          validPrefix: completeRecords > 0,
          firstRecordValid,
          firstSeconds,
          firstLength,
          firstType,
          exactSingleRecord: false,
          singleRecordStructurallyValid: false,
        };
      }
      typeCode = reader.u8(offset + PACKETLOGGER_HEADER_BYTES);
      if (!isKnownPacketLoggerType(typeCode)) {
        return {
          completeRecords,
          validPrefix: false,
          firstRecordValid,
          firstSeconds,
          firstLength,
          firstType,
          exactSingleRecord: false,
          singleRecordStructurallyValid: false,
        };
      }
    }
    if (completeRecords === 0) {
      firstRecordValid = typeCode !== null;
      firstSeconds = seconds;
      firstLength = length;
      firstType = typeCode;
      if (typeCode !== null && recordEnd <= bytes.length) {
        singleRecordStructurallyValid = hasConsistentSingleRecordPayload(
          reader,
          typeCode,
          offset + PACKETLOGGER_HEADER_BYTES + 1,
          length - PACKETLOGGER_MIN_TYPED_RECORD_LEN,
        );
      }
    }
    if (recordEnd > fileSize) {
      return {
        completeRecords,
        validPrefix: completeRecords > 0 || (firstType !== null && length >= 9),
        firstRecordValid,
        firstSeconds,
        firstLength,
        firstType,
        exactSingleRecord: false,
        singleRecordStructurallyValid: false,
      };
    }
    if (recordEnd > bytes.length) {
      return {
        completeRecords,
        validPrefix: true,
        firstRecordValid,
        firstSeconds,
        firstLength,
        firstType,
        exactSingleRecord: false,
        singleRecordStructurallyValid: false,
      };
    }
    completeRecords++;
    offset = recordEnd;
    if (offset === fileSize) break;
  }

  const exactSingleRecord =
    completeRecords === 1 && 4 + firstLength === fileSize;
  return {
    completeRecords,
    validPrefix:
      completeRecords > 0 &&
      (offset === fileSize ||
        completeRecords >= PACKETLOGGER_PROBE_RECORDS ||
        offset + PACKETLOGGER_HEADER_BYTES > bytes.length),
    firstRecordValid,
    firstSeconds,
    firstLength,
    firstType,
    exactSingleRecord,
    singleRecordStructurallyValid,
  };
};

export const detectPacketLoggerByteOrder = (
  bytes: Uint8Array,
): PacketLoggerByteOrder | null => {
  if (bytes.length < PACKETLOGGER_HEADER_BYTES) return null;
  const big = probeByteOrder(bytes, bytes.length, false);
  const little = probeByteOrder(bytes, bytes.length, true);
  if (big.validPrefix && (big.completeRecords > 0 || big.firstType !== null))
    return "big-endian";
  if (
    little.validPrefix &&
    (little.completeRecords > 0 || little.firstType !== null)
  )
    return "little-endian";
  if (big.firstRecordValid && !little.firstRecordValid) return "big-endian";
  if (little.firstRecordValid && !big.firstRecordValid) return "little-endian";
  if (big.firstRecordValid && little.firstRecordValid)
    return big.completeRecords >= little.completeRecords
      ? "big-endian"
      : "little-endian";
  return null;
};

const matchesStrictProbe = (probe: ProbeSummary): boolean => {
  if (!probe.validPrefix || probe.firstType === null) return false;
  if (probe.completeRecords >= 2) {
    return (
      isPlausibleTimestamp(probe.firstSeconds) ||
      (probe.firstSeconds === 0 && probe.singleRecordStructurallyValid)
    );
  }
  if (probe.exactSingleRecord) {
    return (
      isPlausibleTimestamp(probe.firstSeconds) &&
      probe.firstLength >= 10 &&
      probe.singleRecordStructurallyValid
    );
  }
  return false;
};

export const hasPacketLoggerHeader = (
  prefix: Uint8Array,
  fileSize = prefix.length,
): boolean => {
  if (
    fileSize < PACKETLOGGER_HEADER_BYTES + 1 ||
    prefix.length < PACKETLOGGER_HEADER_BYTES + 1
  )
    return false;
  if (matchesStrictProbe(probeByteOrder(prefix, fileSize, false))) return true;
  return matchesStrictProbe(probeByteOrder(prefix, fileSize, true));
};

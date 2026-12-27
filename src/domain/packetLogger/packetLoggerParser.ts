import { byteToHex } from "../../kernel/byteToHex.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { BinaryReader } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { Budget } from "../budget.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  PACKETLOGGER_MAX_ADVERTISED_DEVICES,
  PACKETLOGGER_MAX_ATT_ROUTES,
  PACKETLOGGER_MAX_CONNECTIONS,
  PACKETLOGGER_MAX_DIAGNOSTICS,
  PACKETLOGGER_MAX_DISCONNECT_REASONS_PER_CONNECTION,
  PACKETLOGGER_MAX_DISCOVERED_CHARACTERISTICS,
  PACKETLOGGER_MAX_DISCOVERED_DESCRIPTORS,
  PACKETLOGGER_MAX_DISCOVERED_SERVICES,
  PACKETLOGGER_MAX_NAMES_PER_ADVERTISER,
  PACKETLOGGER_MAX_REASSEMBLY_BYTES,
  PACKETLOGGER_MAX_REASSEMBLY_STREAMS,
  PACKETLOGGER_MAX_RECORDS,
  PACKETLOGGER_MAX_TEXT_CHARACTERS,
  PACKETLOGGER_MAX_TRACKED,
  PACKETLOGGER_MAX_UUIDS_PER_ADVERTISER,
  type PacketLoggerArtifact,
  type PacketLoggerAttOpcodeName,
  type PacketLoggerCapture,
  type PacketLoggerDiagnosticCode,
  type PacketLoggerGattProperty,
  type PacketLoggerPeerAddressType,
  type PacketLoggerRecord,
} from "./packetLogger.js";
import {
  describePacketLoggerType,
  detectPacketLoggerByteOrder,
  isKnownPacketLoggerType,
  PACKETLOGGER_HEADER_BYTES,
  PACKETLOGGER_MAX_RECORD_LEN,
  PACKETLOGGER_MAX_USECS,
  PACKETLOGGER_MIN_RECORD_LEN,
  PACKETLOGGER_MIN_TYPED_RECORD_LEN,
  type PacketLoggerDirection,
  type PacketLoggerPacketType,
} from "./packetLoggerFormat.js";

const FORMAT = "packetlogger";
const DECODE_BATCH = 2048;
const MAX_UNIX_UTC_SECONDS = 4_102_444_800;
const MIN_UNIX_UTC_SECONDS = 946_684_800;

export interface ParsePacketLoggerOptions {
  readonly offset?: number;
  readonly maxRecords?: number;
  readonly connectionHandle?: number | undefined;
  readonly attributeHandle?: number | undefined;
  readonly attOnly?: boolean;
  readonly maxAttPayloadBytes?: number | undefined;
}

const formatHex = (value: number, minWidth = 2): string =>
  `0x${value.toString(16).padStart(minWidth, "0")}`;

const formatUtc = (seconds: number, microseconds: number): string | null => {
  if (seconds < MIN_UNIX_UTC_SECONDS || seconds > MAX_UNIX_UTC_SECONDS)
    return null;
  const millis = seconds * 1000 + Math.floor(microseconds / 1000);
  const date = new Date(millis);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  const remainder = String(microseconds % 1000).padStart(3, "0");
  return iso.replace("Z", `${remainder}Z`);
};

const formatBleAddress = (bytes: Uint8Array, start: number): string => {
  const octets: string[] = [];
  for (let index = 5; index >= 0; index--) {
    octets.push(byteToHex(bytes[start + index]!).toUpperCase());
  }
  return octets.join(":");
};

const formatUuid16 = (value: number): string => formatHex(value, 4);

const formatUuid128Le = (bytes: Uint8Array, start: number): string => {
  const hex: string[] = [];
  for (let index = 15; index >= 0; index--) {
    hex.push(byteToHex(bytes[start + index]!));
  }
  const joined = hex.join("");
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`;
};

const peerAddressTypeOf = (value: number): PacketLoggerPeerAddressType => {
  if (value === 0x00) return "public";
  if (value === 0x01) return "random";
  if (value === 0x02) return "public-identity";
  if (value === 0x03) return "random-identity";
  return "unknown";
};

const pbFlagName = (
  value: number,
):
  | "first-non-flushable"
  | "continuing-fragment"
  | "first-flushable"
  | "complete-pdu" => {
  if (value === 0) return "first-non-flushable";
  if (value === 1) return "continuing-fragment";
  if (value === 2) return "first-flushable";
  return "complete-pdu";
};

const l2capChannelName = (
  cid: number,
):
  | "att"
  | "smp"
  | "l2cap-signaling"
  | "le-l2cap-signaling"
  | "dynamic-or-unknown" => {
  if (cid === 0x0001) return "l2cap-signaling";
  if (cid === 0x0004) return "att";
  if (cid === 0x0005) return "le-l2cap-signaling";
  if (cid === 0x0006) return "smp";
  return "dynamic-or-unknown";
};

const ATT_OPCODE_NAMES: ReadonlyMap<number, PacketLoggerAttOpcodeName> =
  new Map([
    [0x01, "error-response"],
    [0x02, "exchange-mtu-request"],
    [0x03, "exchange-mtu-response"],
    [0x04, "find-information-request"],
    [0x05, "find-information-response"],
    [0x06, "find-by-type-value-request"],
    [0x07, "find-by-type-value-response"],
    [0x08, "read-by-type-request"],
    [0x09, "read-by-type-response"],
    [0x0a, "read-request"],
    [0x0b, "read-response"],
    [0x0c, "read-blob-request"],
    [0x0d, "read-blob-response"],
    [0x0e, "read-multiple-request"],
    [0x0f, "read-multiple-response"],
    [0x10, "read-by-group-type-request"],
    [0x11, "read-by-group-type-response"],
    [0x12, "write-request"],
    [0x13, "write-response"],
    [0x16, "prepare-write-request"],
    [0x17, "prepare-write-response"],
    [0x18, "execute-write-request"],
    [0x19, "execute-write-response"],
    [0x20, "read-multiple-variable-request"],
    [0x21, "read-multiple-variable-response"],
    [0x23, "multiple-handle-value-notification"],
    [0x1b, "handle-value-notification"],
    [0x1d, "handle-value-indication"],
    [0x1e, "handle-value-confirmation"],
    [0x52, "write-command"],
    [0xd2, "signed-write-command"],
  ]);

const attOpcodeName = (opcode: number): PacketLoggerAttOpcodeName =>
  ATT_OPCODE_NAMES.get(opcode) ?? "unknown";

const decodeGattProperties = (mask: number): PacketLoggerGattProperty[] => {
  const properties: PacketLoggerGattProperty[] = [];
  if ((mask & 0x01) !== 0) properties.push("broadcast");
  if ((mask & 0x02) !== 0) properties.push("read");
  if ((mask & 0x04) !== 0) properties.push("write-without-response");
  if ((mask & 0x08) !== 0) properties.push("write");
  if ((mask & 0x10) !== 0) properties.push("notify");
  if ((mask & 0x20) !== 0) properties.push("indicate");
  if ((mask & 0x40) !== 0) properties.push("authenticated-signed-writes");
  if ((mask & 0x80) !== 0) properties.push("extended-properties");
  return properties;
};

const toSignedInt8 = (value: number): number =>
  value >= 0x80 ? value - 0x100 : value;

const decodeCleanUtf8 = (bytes: Uint8Array): string | null => {
  if (bytes.length === 0 || bytes.length > 256) return null;
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  if (end === 0) return null;
  const decoded = decodeUtf8PreservingBomOrNull(bytes.subarray(0, end));
  if (decoded === null) return null;
  for (let index = 0; index < decoded.length; index++) {
    const code = decoded.charCodeAt(index);
    if (code < 0x20 && code !== 0x09) return null;
  }
  return decoded;
};

interface ConnectionState {
  readonly connectionHandle: number;
  peerAddress: string | null;
  peerAddressType: PacketLoggerPeerAddressType | null;
  deviceName: string | null;
  aclTxPackets: number;
  aclRxPackets: number;
  attPackets: number;
  smpPackets: number;
  fragmentedL2capPackets: number;
  clientRxMtu: number | null;
  serverRxMtu: number | null;
  encryptionEnabled: boolean | null;
  readonly disconnectReasons: string[];
  pendingGroupTypeUuid: string | null;
  pendingReadByTypeUuid: string | null;
  pendingReadHandle: number | null;
}

interface AdvertiserState {
  readonly address: string;
  addressType: PacketLoggerPeerAddressType;
  readonly names: string[];
  readonly nameSet: Set<string>;
  readonly serviceUuids: string[];
  readonly uuidSet: Set<string>;
  reports: number;
  lastRssi: number | null;
}

interface AttRouteState {
  readonly connectionHandle: number;
  readonly attributeHandle: number;
  readonly direction: "host-to-controller" | "controller-to-host";
  readonly attOpcode: number;
  readonly attOpcodeName: PacketLoggerAttOpcodeName;
  packets: number;
  totalValueBytes: number;
}

interface ServiceEntry {
  readonly connectionHandle: number;
  readonly startHandle: number;
  readonly endHandle: number;
  readonly uuid: string;
  readonly serviceKind: "primary" | "secondary";
}

interface CharacteristicEntry {
  readonly connectionHandle: number;
  readonly declarationHandle: number;
  readonly valueHandle: number;
  readonly propertiesMask: number;
  readonly uuid: string;
}

interface DescriptorEntry {
  readonly connectionHandle: number;
  readonly handle: number;
  readonly uuid: string;
}

interface DiagnosticEntry {
  readonly offset: number | null;
  readonly code: PacketLoggerDiagnosticCode;
  readonly message: string;
}

type L2capChannelName =
  | "att"
  | "smp"
  | "l2cap-signaling"
  | "le-l2cap-signaling"
  | "dynamic-or-unknown";

type L2capReassemblyStage = "start" | "continuation" | "reassembled" | "orphan";

interface PendingL2capStream {
  readonly startOffset: number;
  readonly cid: number;
  readonly channel: L2capChannelName;
  readonly expectedLength: number;
  readonly buffer: Buffer;
  receivedBytes: number;
  fragmentCount: number;
  listedRecordIndex: number | null;
}

interface RecordTimestamp {
  readonly seconds: number;
  readonly microseconds: number;
}

const compareTime = (a: RecordTimestamp, b: RecordTimestamp): number =>
  a.seconds !== b.seconds
    ? a.seconds - b.seconds
    : a.microseconds - b.microseconds;

class PacketLoggerParser {
  readonly le: BinaryReader;
  readonly packetTypeCounts = new Map<
    number,
    {
      readonly packetType: PacketLoggerPacketType;
      readonly direction: PacketLoggerDirection;
      count: number;
    }
  >();
  readonly connections = new Map<number, ConnectionState>();
  readonly advertisers = new Map<string, AdvertiserState>();
  readonly services = new Map<string, ServiceEntry>();
  readonly characteristics = new Map<string, CharacteristicEntry>();
  readonly descriptors = new Map<string, DescriptorEntry>();
  readonly handleUuids = new Map<string, string>();
  readonly attRoutes = new Map<string, AttRouteState>();
  readonly pendingReassembly = new Map<string, PendingL2capStream>();
  readonly diagnostics: DiagnosticEntry[] = [];
  readonly listedRecords: PacketLoggerRecord[] = [];
  readonly offset: number;
  readonly maxRecords: number;
  readonly connectionFilter: number | undefined;
  readonly attributeFilter: number | undefined;
  readonly attOnly: boolean;
  readonly maxAttPayloadBytes: number | undefined;

  totalRecords = 0;
  matchedRecords = 0;
  hciCommands = 0;
  hciEvents = 0;
  aclTx = 0;
  aclRx = 0;
  attPackets = 0;
  smpPackets = 0;
  fragmentedL2capPackets = 0;
  reassembledL2capPdus = 0;
  totalDiagnostics = 0;
  totalConnections = 0;
  totalAdvertisers = 0;
  totalServices = 0;
  totalCharacteristics = 0;
  totalDescriptors = 0;
  totalAttRoutes = 0;
  readonly textBudget = new Budget(PACKETLOGGER_MAX_TEXT_CHARACTERS);
  readonly reassemblyBudget = new Budget(PACKETLOGGER_MAX_REASSEMBLY_BYTES);
  readonly attPayloadBudget: Budget | null;
  attPayloadsExtracted = 0;
  attPayloadsOmittedBudget = 0;
  attPayloadsFragmented = 0;
  trackingLimitReported = false;
  diagnosticLimitReported = false;
  examinedBytes = 0;
  earliest: RecordTimestamp | null = null;
  latest: RecordTimestamp | null = null;

  constructor(
    readonly bytes: Buffer,
    readonly artifact: PacketLoggerArtifact,
    options: ParsePacketLoggerOptions,
  ) {
    this.le = new BinaryReader(bytes, true, FORMAT);
    this.offset = options.offset ?? 0;
    this.maxRecords = options.maxRecords ?? PACKETLOGGER_MAX_RECORDS;
    this.connectionFilter = options.connectionHandle;
    this.attributeFilter = options.attributeHandle;
    this.attOnly = options.attOnly ?? false;
    this.maxAttPayloadBytes = options.maxAttPayloadBytes;
    this.attPayloadBudget =
      options.maxAttPayloadBytes === undefined
        ? null
        : new Budget(options.maxAttPayloadBytes);
  }

  addDiagnostic(
    offset: number | null,
    code: PacketLoggerDiagnosticCode,
    message: string,
  ): void {
    this.totalDiagnostics++;
    if (this.diagnostics.length < PACKETLOGGER_MAX_DIAGNOSTICS) {
      this.diagnostics.push({ offset, code, message });
      return;
    }
    if (!this.diagnosticLimitReported) {
      this.diagnosticLimitReported = true;
      this.diagnostics[PACKETLOGGER_MAX_DIAGNOSTICS - 1] = {
        offset,
        code: "diagnostic-limit-reached",
        message: `Retained ${PACKETLOGGER_MAX_DIAGNOSTICS} diagnostics; additional diagnostics are counted in summary.diagnostics.`,
      };
    }
  }

  reportTrackingLimit(offset: number, subject: string): void {
    if (this.trackingLimitReported) return;
    this.trackingLimitReported = true;
    this.addDiagnostic(
      offset,
      "tracking-limit-reached",
      `Stopped tracking additional ${subject} after reaching REA tracking bounds.`,
    );
  }

  admitText(text: string): boolean {
    return this.textBudget.tryCharge(text.length);
  }

  getOrCreateConnection(
    handle: number,
    recordOffset: number,
  ): ConnectionState | null {
    const existing = this.connections.get(handle);
    if (existing !== undefined) return existing;
    this.totalConnections++;
    if (this.connections.size >= PACKETLOGGER_MAX_TRACKED) {
      this.reportTrackingLimit(recordOffset, "connections");
      return null;
    }
    const created: ConnectionState = {
      connectionHandle: handle,
      peerAddress: null,
      peerAddressType: null,
      deviceName: null,
      aclTxPackets: 0,
      aclRxPackets: 0,
      attPackets: 0,
      smpPackets: 0,
      fragmentedL2capPackets: 0,
      clientRxMtu: null,
      serverRxMtu: null,
      encryptionEnabled: null,
      disconnectReasons: [],
      pendingGroupTypeUuid: null,
      pendingReadByTypeUuid: null,
      pendingReadHandle: null,
    };
    this.connections.set(handle, created);
    return created;
  }

  recordHandleUuid(
    connectionHandle: number,
    handle: number,
    uuid: string,
  ): void {
    const key = `${connectionHandle}:${handle}`;
    if (
      !this.handleUuids.has(key) &&
      this.handleUuids.size < PACKETLOGGER_MAX_TRACKED
    )
      this.handleUuids.set(key, uuid);
  }

  lookupHandleUuid(connectionHandle: number, handle: number): string | null {
    return this.handleUuids.get(`${connectionHandle}:${handle}`) ?? null;
  }

  recordAdvertisingData(
    address: string,
    addressType: PacketLoggerPeerAddressType,
    dataStart: number,
    dataLen: number,
    rssi: number | null,
    recordOffset: number,
  ): void {
    let adv = this.advertisers.get(address);
    if (adv === undefined) {
      this.totalAdvertisers++;
      if (this.advertisers.size >= PACKETLOGGER_MAX_TRACKED) {
        this.reportTrackingLimit(recordOffset, "advertised devices");
        return;
      }
      adv = {
        address,
        addressType,
        names: [],
        nameSet: new Set(),
        serviceUuids: [],
        uuidSet: new Set(),
        reports: 0,
        lastRssi: null,
      };
      this.advertisers.set(address, adv);
    }
    adv.reports++;
    adv.addressType = addressType;
    if (rssi !== null) adv.lastRssi = rssi;

    const end = dataStart + dataLen;
    let pos = dataStart;
    while (pos < end) {
      const adLen = this.le.u8(pos);
      if (adLen === 0 || pos + 1 + adLen > end) break;
      const adType = this.le.u8(pos + 1);
      const valueStart = pos + 2;
      const valueLen = adLen - 1;
      if (
        (adType === 0x08 || adType === 0x09) &&
        adv.names.length < PACKETLOGGER_MAX_NAMES_PER_ADVERTISER
      ) {
        const name = decodeCleanUtf8(
          this.bytes.subarray(valueStart, valueStart + valueLen),
        );
        if (name !== null && !adv.nameSet.has(name) && this.admitText(name)) {
          adv.nameSet.add(name);
          adv.names.push(name);
        }
      } else if (adType === 0x02 || adType === 0x03) {
        for (
          let offset = 0;
          offset + 2 <= valueLen &&
          adv.serviceUuids.length < PACKETLOGGER_MAX_UUIDS_PER_ADVERTISER;
          offset += 2
        ) {
          const uuid = formatUuid16(this.le.u16(valueStart + offset));
          if (!adv.uuidSet.has(uuid)) {
            adv.uuidSet.add(uuid);
            adv.serviceUuids.push(uuid);
          }
        }
      } else if (adType === 0x06 || adType === 0x07) {
        for (
          let offset = 0;
          offset + 16 <= valueLen &&
          adv.serviceUuids.length < PACKETLOGGER_MAX_UUIDS_PER_ADVERTISER;
          offset += 16
        ) {
          const uuid = formatUuid128Le(this.bytes, valueStart + offset);
          if (!adv.uuidSet.has(uuid)) {
            adv.uuidSet.add(uuid);
            adv.serviceUuids.push(uuid);
          }
        }
      }
      pos += 1 + adLen;
    }
  }

  parseHciEvent(
    payloadStart: number,
    payloadBytes: number,
    recordOffset: number,
  ): {
    readonly hciEventCode?: string;
    readonly hciLeSubeventCode?: string;
    readonly connectionHandle?: number;
  } {
    if (payloadBytes < 2) return {};
    const eventCode = this.le.u8(payloadStart);
    const paramLen = this.le.u8(payloadStart + 1);
    const paramStart = payloadStart + 2;
    const available = Math.min(paramLen, payloadBytes - 2);

    if (eventCode === 0x05 && available >= 4) {
      const connHandle = this.le.u16(paramStart + 1) & 0x0fff;
      const reason = formatHex(this.le.u8(paramStart + 3));
      this.abandonConnectionStreams(connHandle, "connection disconnected");
      const conn = this.getOrCreateConnection(connHandle, recordOffset);
      if (
        conn !== null &&
        conn.disconnectReasons.length <
          PACKETLOGGER_MAX_DISCONNECT_REASONS_PER_CONNECTION
      )
        conn.disconnectReasons.push(reason);
      return {
        hciEventCode: formatHex(eventCode),
        connectionHandle: connHandle,
      };
    }

    if (eventCode === 0x08 && available >= 4) {
      const status = this.le.u8(paramStart);
      const connHandle = this.le.u16(paramStart + 1) & 0x0fff;
      const enabled = this.le.u8(paramStart + 3) !== 0;
      const conn = this.getOrCreateConnection(connHandle, recordOffset);
      if (conn !== null && status === 0) conn.encryptionEnabled = enabled;
      return {
        hciEventCode: formatHex(eventCode),
        connectionHandle: connHandle,
      };
    }

    if (eventCode === 0x30 && available >= 3) {
      const status = this.le.u8(paramStart);
      const connHandle = this.le.u16(paramStart + 1) & 0x0fff;
      const conn = this.getOrCreateConnection(connHandle, recordOffset);
      if (conn !== null && status === 0) conn.encryptionEnabled = true;
      return {
        hciEventCode: formatHex(eventCode),
        connectionHandle: connHandle,
      };
    }

    if (eventCode === 0x59 && available >= 5) {
      const status = this.le.u8(paramStart);
      const connHandle = this.le.u16(paramStart + 1) & 0x0fff;
      const enabled = this.le.u8(paramStart + 3) !== 0;
      const conn = this.getOrCreateConnection(connHandle, recordOffset);
      if (conn !== null && status === 0) conn.encryptionEnabled = enabled;
      return {
        hciEventCode: formatHex(eventCode),
        connectionHandle: connHandle,
      };
    }

    if (eventCode === 0x3e && available >= 1) {
      const subevent = this.le.u8(paramStart);
      if (
        (subevent === 0x01 && available >= 14) ||
        (subevent === 0x0a && available >= 14)
      ) {
        const status = this.le.u8(paramStart + 1);
        const connHandle = this.le.u16(paramStart + 2) & 0x0fff;
        const addrType = peerAddressTypeOf(this.le.u8(paramStart + 5));
        const address = formatBleAddress(this.bytes, paramStart + 6);
        if (status === 0) {
          const conn = this.getOrCreateConnection(connHandle, recordOffset);
          if (conn !== null) {
            conn.peerAddress = address;
            conn.peerAddressType = addrType;
          }
        }
        return {
          hciEventCode: formatHex(eventCode),
          hciLeSubeventCode: formatHex(subevent),
          connectionHandle: connHandle,
        };
      }

      if (subevent === 0x03 && available >= 4) {
        const connHandle = this.le.u16(paramStart + 2) & 0x0fff;
        return {
          hciEventCode: formatHex(eventCode),
          hciLeSubeventCode: formatHex(subevent),
          connectionHandle: connHandle,
        };
      }

      if (subevent === 0x02 && available >= 2) {
        const numReports = this.le.u8(paramStart + 1);
        let pos = paramStart + 2;
        const end = paramStart + available;
        for (let index = 0; index < numReports && pos + 9 <= end; index++) {
          const addrType = peerAddressTypeOf(this.le.u8(pos + 1));
          const address = formatBleAddress(this.bytes, pos + 2);
          const dataLen = this.le.u8(pos + 8);
          const dataStart = pos + 9;
          if (dataStart + dataLen + 1 > end) break;
          const rssi = toSignedInt8(this.le.u8(dataStart + dataLen));
          this.recordAdvertisingData(
            address,
            addrType,
            dataStart,
            dataLen,
            rssi,
            recordOffset,
          );
          pos = dataStart + dataLen + 1;
        }
      }

      if (subevent === 0x0d && available >= 2) {
        const numReports = this.le.u8(paramStart + 1);
        let pos = paramStart + 2;
        const end = paramStart + available;
        for (let index = 0; index < numReports && pos + 24 <= end; index++) {
          const addrType = peerAddressTypeOf(this.le.u8(pos + 2));
          const address = formatBleAddress(this.bytes, pos + 3);
          const rssiByte = this.le.u8(pos + 13);
          const rssi = rssiByte === 0x7f ? null : toSignedInt8(rssiByte);
          const dataLen = this.le.u8(pos + 23);
          const dataStart = pos + 24;
          if (dataStart + dataLen > end) break;
          this.recordAdvertisingData(
            address,
            addrType,
            dataStart,
            dataLen,
            rssi,
            recordOffset,
          );
          pos = dataStart + dataLen;
        }
      }

      return {
        hciEventCode: formatHex(eventCode),
        hciLeSubeventCode: formatHex(subevent),
      };
    }

    return { hciEventCode: formatHex(eventCode) };
  }

  recordAttRoute(
    connectionHandle: number,
    attributeHandle: number,
    direction: "host-to-controller" | "controller-to-host",
    opcode: number,
    opcodeName: PacketLoggerAttOpcodeName,
    valueBytes: number,
    recordOffset: number,
  ): void {
    const key = `${connectionHandle}:${attributeHandle}:${direction}:${opcode}`;
    const existing = this.attRoutes.get(key);
    if (existing !== undefined) {
      existing.packets++;
      existing.totalValueBytes += valueBytes;
      return;
    }
    this.totalAttRoutes++;
    if (this.attRoutes.size >= PACKETLOGGER_MAX_TRACKED) {
      this.reportTrackingLimit(recordOffset, "ATT handle routes");
      return;
    }
    this.attRoutes.set(key, {
      connectionHandle,
      attributeHandle,
      direction,
      attOpcode: opcode,
      attOpcodeName: opcodeName,
      packets: 1,
      totalValueBytes: valueBytes,
    });
  }

  abandonPendingStream(key: string, reason: string): void {
    const pending = this.pendingReassembly.get(key);
    if (pending === undefined) return;
    this.pendingReassembly.delete(key);
    this.reassemblyBudget.refund(pending.expectedLength);
    this.addDiagnostic(
      pending.startOffset,
      "fragmented-l2cap",
      `Incomplete L2CAP PDU starting at offset ${pending.startOffset} received ${pending.receivedBytes} of ${pending.expectedLength} bytes (${reason}).`,
    );
    if (
      pending.cid === 0x0004 &&
      this.maxAttPayloadBytes !== undefined &&
      pending.listedRecordIndex !== null
    ) {
      const existing = this.listedRecords[pending.listedRecordIndex];
      if (existing !== undefined && existing.att_value_status === undefined) {
        this.listedRecords[pending.listedRecordIndex] = {
          ...existing,
          att_value_status: "fragmented",
        };
        this.attPayloadsFragmented++;
      }
    }
  }

  abandonConnectionStreams(connectionHandle: number, reason: string): void {
    this.abandonPendingStream(`${connectionHandle}:host-to-controller`, reason);
    this.abandonPendingStream(`${connectionHandle}:controller-to-host`, reason);
  }

  flushPendingStreamsAtEof(): void {
    for (const key of this.pendingReassembly.keys()) {
      this.abandonPendingStream(key, "reached end of capture");
    }
  }

  parseAttPdu(
    conn: ConnectionState | null,
    connectionHandle: number,
    direction: "host-to-controller" | "controller-to-host",
    sourceBytes: Buffer,
    reader: BinaryReader,
    attStart: number,
    attAvailable: number,
    isContiguousInFile: boolean,
    recordOffset: number,
  ): {
    readonly attOpcode: string;
    readonly attOpcodeName: PacketLoggerAttOpcodeName;
    readonly attributeHandle?: number;
    readonly attRequestOpcode?: string;
    readonly attErrorCode?: string;
    readonly attMtu?: number;
    readonly attValueOffset?: number;
    readonly attValueBytes?: number;
    readonly attValueSource?: Buffer;
  } {
    const opcode = reader.u8(attStart);
    const opcodeName = attOpcodeName(opcode);

    if (opcode === 0x01) {
      if (attAvailable < 5) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          "ATT Error Response has fewer than 5 bytes.",
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const reqOpcode = reader.u8(attStart + 1);
      const attrHandle = reader.u16(attStart + 2);
      const errCode = reader.u8(attStart + 4);
      if (conn !== null) {
        if (reqOpcode === 0x10) conn.pendingGroupTypeUuid = null;
        if (reqOpcode === 0x08) conn.pendingReadByTypeUuid = null;
        if (reqOpcode === 0x0a) conn.pendingReadHandle = null;
      }
      this.recordAttRoute(
        connectionHandle,
        attrHandle,
        direction,
        opcode,
        opcodeName,
        0,
        recordOffset,
      );
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attributeHandle: attrHandle,
        attRequestOpcode: formatHex(reqOpcode),
        attErrorCode: formatHex(errCode),
      };
    }

    if (opcode === 0x02 || opcode === 0x03) {
      if (attAvailable < 3) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          "ATT Exchange MTU PDU has fewer than 3 bytes.",
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const mtu = reader.u16(attStart + 1);
      if (conn !== null) {
        if (opcode === 0x02) conn.clientRxMtu = mtu;
        else conn.serverRxMtu = mtu;
      }
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attMtu: mtu,
      };
    }

    if (opcode === 0x05 && attAvailable >= 2) {
      const fmt = reader.u8(attStart + 1);
      const entrySize = fmt === 0x01 ? 4 : fmt === 0x02 ? 18 : 0;
      if (entrySize > 0) {
        for (
          let pos = attStart + 2;
          pos + entrySize <= attStart + attAvailable;
          pos += entrySize
        ) {
          const handle = reader.u16(pos);
          const uuid =
            entrySize === 4
              ? formatUuid16(reader.u16(pos + 2))
              : formatUuid128Le(sourceBytes, pos + 2);
          this.recordHandleUuid(connectionHandle, handle, uuid);
          const key = `${connectionHandle}:${handle}`;
          if (!this.descriptors.has(key)) {
            this.totalDescriptors++;
            if (this.descriptors.size < PACKETLOGGER_MAX_TRACKED) {
              this.descriptors.set(key, { connectionHandle, handle, uuid });
            } else {
              this.reportTrackingLimit(recordOffset, "discovered descriptors");
            }
          }
        }
      }
      return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
    }

    if (opcode === 0x10 && (attAvailable === 7 || attAvailable === 21)) {
      const groupUuid =
        attAvailable === 7
          ? formatUuid16(reader.u16(attStart + 5))
          : formatUuid128Le(sourceBytes, attStart + 5);
      if (conn !== null) conn.pendingGroupTypeUuid = groupUuid;
      return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
    }

    if (opcode === 0x11 && attAvailable >= 2) {
      const groupUuid = conn?.pendingGroupTypeUuid ?? null;
      if (conn !== null) conn.pendingGroupTypeUuid = null;
      const entryLen = reader.u8(attStart + 1);
      if (
        (groupUuid === "0x2800" || groupUuid === "0x2801") &&
        (entryLen === 6 || entryLen === 20)
      ) {
        const serviceKind = groupUuid === "0x2800" ? "primary" : "secondary";
        for (
          let pos = attStart + 2;
          pos + entryLen <= attStart + attAvailable;
          pos += entryLen
        ) {
          const startHandle = reader.u16(pos);
          const endHandle = reader.u16(pos + 2);
          const uuid =
            entryLen === 6
              ? formatUuid16(reader.u16(pos + 4))
              : formatUuid128Le(sourceBytes, pos + 4);
          const key = `${connectionHandle}:${startHandle}:${endHandle}`;
          if (!this.services.has(key)) {
            this.totalServices++;
            if (this.services.size < PACKETLOGGER_MAX_TRACKED) {
              this.services.set(key, {
                connectionHandle,
                startHandle,
                endHandle,
                uuid,
                serviceKind,
              });
            } else {
              this.reportTrackingLimit(recordOffset, "discovered services");
            }
          }
        }
      }
      return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
    }

    if (opcode === 0x08 && (attAvailable === 7 || attAvailable === 21)) {
      const typeUuid =
        attAvailable === 7
          ? formatUuid16(reader.u16(attStart + 5))
          : formatUuid128Le(sourceBytes, attStart + 5);
      if (conn !== null) conn.pendingReadByTypeUuid = typeUuid;
      return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
    }

    if (opcode === 0x09 && attAvailable >= 2) {
      const typeUuid = conn?.pendingReadByTypeUuid ?? null;
      if (conn !== null) conn.pendingReadByTypeUuid = null;
      const entryLen = reader.u8(attStart + 1);
      if (typeUuid === "0x2803" && (entryLen === 7 || entryLen === 21)) {
        for (
          let pos = attStart + 2;
          pos + entryLen <= attStart + attAvailable;
          pos += entryLen
        ) {
          const declarationHandle = reader.u16(pos);
          const propertiesMask = reader.u8(pos + 2);
          const valueHandle = reader.u16(pos + 3);
          const uuid =
            entryLen === 7
              ? formatUuid16(reader.u16(pos + 5))
              : formatUuid128Le(sourceBytes, pos + 5);
          this.recordHandleUuid(connectionHandle, valueHandle, uuid);
          const key = `${connectionHandle}:${valueHandle}`;
          if (!this.characteristics.has(key)) {
            this.totalCharacteristics++;
            if (this.characteristics.size < PACKETLOGGER_MAX_TRACKED) {
              this.characteristics.set(key, {
                connectionHandle,
                declarationHandle,
                valueHandle,
                propertiesMask,
                uuid,
              });
            } else {
              this.reportTrackingLimit(
                recordOffset,
                "discovered characteristics",
              );
            }
          }
        }
      } else if (typeUuid === "0x2a00" && entryLen > 2 && conn !== null) {
        const valueStart = attStart + 4;
        const valueEnd = Math.min(
          attStart + 2 + entryLen,
          attStart + attAvailable,
        );
        const name = decodeCleanUtf8(
          sourceBytes.subarray(valueStart, valueEnd),
        );
        if (name !== null && conn.deviceName === null && this.admitText(name))
          conn.deviceName = name;
      }
      return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
    }

    if (opcode === 0x0a) {
      if (attAvailable < 3) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          "ATT Read Request has fewer than 3 bytes.",
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const attrHandle = reader.u16(attStart + 1);
      if (conn !== null) conn.pendingReadHandle = attrHandle;
      this.recordAttRoute(
        connectionHandle,
        attrHandle,
        direction,
        opcode,
        opcodeName,
        0,
        recordOffset,
      );
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attributeHandle: attrHandle,
      };
    }

    if (opcode === 0x0b) {
      const valueOffset = attStart + 1;
      const valueBytes = attAvailable - 1;
      const valueSource = sourceBytes.subarray(
        valueOffset,
        valueOffset + valueBytes,
      );
      const pendingHandle = conn?.pendingReadHandle ?? null;
      if (conn !== null) conn.pendingReadHandle = null;
      if (pendingHandle !== null) {
        if (
          conn !== null &&
          conn.deviceName === null &&
          this.lookupHandleUuid(connectionHandle, pendingHandle) === "0x2a00"
        ) {
          const name = decodeCleanUtf8(valueSource);
          if (name !== null && this.admitText(name)) conn.deviceName = name;
        }
        this.recordAttRoute(
          connectionHandle,
          pendingHandle,
          direction,
          opcode,
          opcodeName,
          valueBytes,
          recordOffset,
        );
      }
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        ...(pendingHandle === null ? {} : { attributeHandle: pendingHandle }),
        ...(isContiguousInFile ? { attValueOffset: valueOffset } : {}),
        attValueBytes: valueBytes,
        attValueSource: valueSource,
      };
    }

    if (opcode === 0x0c) {
      if (attAvailable < 5) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          "ATT Read Blob Request has fewer than 5 bytes.",
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const attrHandle = reader.u16(attStart + 1);
      this.recordAttRoute(
        connectionHandle,
        attrHandle,
        direction,
        opcode,
        opcodeName,
        0,
        recordOffset,
      );
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attributeHandle: attrHandle,
      };
    }

    if (
      opcode === 0x12 ||
      opcode === 0x1b ||
      opcode === 0x1d ||
      opcode === 0x52 ||
      opcode === 0xd2
    ) {
      if (attAvailable < 3) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          `ATT ${opcodeName} has fewer than 3 bytes.`,
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const attrHandle = reader.u16(attStart + 1);
      const valueOffset = attStart + 3;
      const valueBytes = attAvailable - 3;
      const valueSource = sourceBytes.subarray(
        valueOffset,
        valueOffset + valueBytes,
      );
      this.recordAttRoute(
        connectionHandle,
        attrHandle,
        direction,
        opcode,
        opcodeName,
        valueBytes,
        recordOffset,
      );
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attributeHandle: attrHandle,
        ...(isContiguousInFile ? { attValueOffset: valueOffset } : {}),
        attValueBytes: valueBytes,
        attValueSource: valueSource,
      };
    }

    if (opcode === 0x16 || opcode === 0x17) {
      if (attAvailable < 5) {
        this.addDiagnostic(
          recordOffset,
          "malformed-att",
          `ATT ${opcodeName} has fewer than 5 bytes.`,
        );
        return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
      }
      const attrHandle = reader.u16(attStart + 1);
      const valueOffset = attStart + 5;
      const valueBytes = attAvailable - 5;
      const valueSource = sourceBytes.subarray(
        valueOffset,
        valueOffset + valueBytes,
      );
      this.recordAttRoute(
        connectionHandle,
        attrHandle,
        direction,
        opcode,
        opcodeName,
        valueBytes,
        recordOffset,
      );
      return {
        attOpcode: formatHex(opcode),
        attOpcodeName: opcodeName,
        attributeHandle: attrHandle,
        ...(isContiguousInFile ? { attValueOffset: valueOffset } : {}),
        attValueBytes: valueBytes,
        attValueSource: valueSource,
      };
    }

    return { attOpcode: formatHex(opcode), attOpcodeName: opcodeName };
  }

  *run(): Generator<void, PacketLoggerCapture> {
    const byteOrder = detectPacketLoggerByteOrder(this.bytes);
    if (byteOrder === null) {
      this.addDiagnostic(
        0,
        "not-a-packetlogger-file",
        "Input does not begin with a valid Apple PacketLogger record header.",
      );
      return this.buildResult(null, "not-decoded");
    }

    const headerReader = new BinaryReader(
      this.bytes,
      byteOrder === "little-endian",
      FORMAT,
    );
    let pos = 0;
    let sinceYield = 0;
    let damaged = false;

    while (pos < this.bytes.length) {
      if (sinceYield >= DECODE_BATCH) {
        sinceYield = 0;
        yield;
      }
      sinceYield++;

      if (pos + PACKETLOGGER_HEADER_BYTES > this.bytes.length) {
        damaged = true;
        this.addDiagnostic(
          pos,
          "truncated-record",
          `PacketLogger record header at offset ${pos} requires ${PACKETLOGGER_HEADER_BYTES} bytes, but ${this.bytes.length - pos} remain.`,
        );
        break;
      }

      const declaredLength = headerReader.u32(pos);
      const seconds = headerReader.u32(pos + 4);
      const microseconds = headerReader.u32(pos + 8);
      if (
        declaredLength < PACKETLOGGER_MIN_RECORD_LEN ||
        declaredLength > PACKETLOGGER_MAX_RECORD_LEN ||
        microseconds > PACKETLOGGER_MAX_USECS
      ) {
        damaged = true;
        this.addDiagnostic(
          pos,
          "malformed-record",
          `Invalid PacketLogger header at offset ${pos} (len=${declaredLength}, usecs=${microseconds}).`,
        );
        break;
      }

      const recordBytes = 4 + declaredLength;
      if (pos + recordBytes > this.bytes.length) {
        damaged = true;
        this.addDiagnostic(
          pos,
          "truncated-record",
          `PacketLogger record at offset ${pos} declares ${recordBytes} bytes, but ${this.bytes.length - pos} remain.`,
        );
        break;
      }

      const ordinal = this.totalRecords;
      this.totalRecords++;
      this.examinedBytes = pos + recordBytes;

      const stamp: RecordTimestamp = { seconds, microseconds };
      if (this.earliest === null || compareTime(stamp, this.earliest) < 0)
        this.earliest = stamp;
      if (this.latest === null || compareTime(stamp, this.latest) > 0)
        this.latest = stamp;

      let packetType: PacketLoggerPacketType = "unknown";
      let packetTypeCode: number | null = null;
      let direction: PacketLoggerDirection = "unknown";
      let payloadOffset = pos + PACKETLOGGER_HEADER_BYTES;
      let payloadBytes = 0;

      if (declaredLength >= PACKETLOGGER_MIN_TYPED_RECORD_LEN) {
        packetTypeCode = headerReader.u8(pos + PACKETLOGGER_HEADER_BYTES);
        const described = describePacketLoggerType(packetTypeCode);
        packetType = described.type;
        direction = described.direction;
        payloadOffset = pos + PACKETLOGGER_HEADER_BYTES + 1;
        payloadBytes = declaredLength - PACKETLOGGER_MIN_TYPED_RECORD_LEN;
        if (!isKnownPacketLoggerType(packetTypeCode)) {
          this.addDiagnostic(
            pos,
            "unknown-packet-type",
            `Unknown PacketLogger packet type ${formatHex(packetTypeCode)} at offset ${pos}.`,
          );
        }
        const bucket = this.packetTypeCounts.get(packetTypeCode);
        if (bucket !== undefined) bucket.count++;
        else
          this.packetTypeCounts.set(packetTypeCode, {
            packetType,
            direction,
            count: 1,
          });
      } else {
        this.addDiagnostic(
          pos,
          "malformed-record",
          `PacketLogger record at offset ${pos} omits the packet type byte (len=${declaredLength}).`,
        );
      }

      let hciOpcode: string | undefined;
      let hciEventCode: string | undefined;
      let hciLeSubeventCode: string | undefined;
      let connectionHandle: number | undefined;
      let aclPbFlag:
        | "first-non-flushable"
        | "continuing-fragment"
        | "first-flushable"
        | "complete-pdu"
        | undefined;
      let l2capLength: number | undefined;
      let l2capCid: number | undefined;
      let l2capChannel: L2capChannelName | undefined;
      let l2capFragmented: boolean | undefined;
      let l2capReassembly: L2capReassemblyStage | undefined;
      let l2capFragmentCount: number | undefined;
      let attOpcode: string | undefined;
      let attOpcodeNameValue: PacketLoggerAttOpcodeName | undefined;
      let attributeHandle: number | undefined;
      let attRequestOpcode: string | undefined;
      let attErrorCode: string | undefined;
      let attMtu: number | undefined;
      let attValueOffset: number | undefined;
      let attValueBytes: number | undefined;
      let attValueSource: Buffer | undefined;
      let startedPendingStream: PendingL2capStream | null = null;
      let unreassembledAttFragment = false;

      if (packetType === "hci-command") {
        this.hciCommands++;
        if (payloadBytes >= 2)
          hciOpcode = formatHex(this.le.u16(payloadOffset), 4);
      } else if (packetType === "hci-event") {
        this.hciEvents++;
        const parsedEvent = this.parseHciEvent(
          payloadOffset,
          payloadBytes,
          pos,
        );
        hciEventCode = parsedEvent.hciEventCode;
        hciLeSubeventCode = parsedEvent.hciLeSubeventCode;
        connectionHandle = parsedEvent.connectionHandle;
      } else if (packetType === "acl-tx" || packetType === "acl-rx") {
        const isTx = packetType === "acl-tx";
        const aclDirection = isTx ? "host-to-controller" : "controller-to-host";
        if (isTx) this.aclTx++;
        else this.aclRx++;
        if (payloadBytes < 4) {
          this.addDiagnostic(
            pos,
            "malformed-acl",
            `HCI ACL record at offset ${pos} has ${payloadBytes} bytes (minimum 4).`,
          );
        } else {
          const aclHeader = this.le.u16(payloadOffset);
          const aclDataLength = this.le.u16(payloadOffset + 2);
          connectionHandle = aclHeader & 0x0fff;
          const pbRaw = (aclHeader >> 12) & 0x03;
          aclPbFlag = pbFlagName(pbRaw);
          const conn = this.getOrCreateConnection(connectionHandle, pos);
          if (conn !== null) {
            if (isTx) conn.aclTxPackets++;
            else conn.aclRxPackets++;
          }
          const aclBodyBytes = payloadBytes - 4;
          if (aclDataLength > aclBodyBytes) {
            this.addDiagnostic(
              pos,
              "malformed-acl",
              `HCI ACL record at offset ${pos} declares ${aclDataLength} bytes, but ${aclBodyBytes} are present.`,
            );
          }
          const aclAvailable = Math.min(aclDataLength, aclBodyBytes);
          const streamKey = `${connectionHandle}:${aclDirection}`;
          if (pbRaw === 1) {
            l2capFragmented = true;
            this.fragmentedL2capPackets++;
            if (conn !== null) conn.fragmentedL2capPackets++;
            const pending = this.pendingReassembly.get(streamKey);
            if (pending === undefined) {
              l2capReassembly = "orphan";
              this.addDiagnostic(
                pos,
                "fragmented-l2cap",
                `Continuation ACL fragment at offset ${pos} has no preceding L2CAP start fragment on connection ${connectionHandle}.`,
              );
            } else {
              l2capLength = pending.expectedLength;
              l2capCid = pending.cid;
              l2capChannel = pending.channel;
              const remainingBytes =
                pending.expectedLength - pending.receivedBytes;
              const take = Math.min(aclAvailable, remainingBytes);
              if (aclAvailable > remainingBytes) {
                this.addDiagnostic(
                  pos,
                  "malformed-l2cap",
                  `Continuation ACL fragment at offset ${pos} carries ${aclAvailable} bytes, exceeding the ${remainingBytes} bytes remaining for L2CAP PDU.`,
                );
              }
              if (take > 0) {
                this.bytes.copy(
                  pending.buffer,
                  pending.receivedBytes,
                  payloadOffset + 4,
                  payloadOffset + 4 + take,
                );
                pending.receivedBytes += take;
              }
              pending.fragmentCount += 1;
              if (pending.receivedBytes < pending.expectedLength) {
                l2capReassembly = "continuation";
              } else {
                this.pendingReassembly.delete(streamKey);
                this.reassemblyBudget.refund(pending.expectedLength);
                this.reassembledL2capPdus++;
                l2capReassembly = "reassembled";
                l2capFragmentCount = pending.fragmentCount;
                if (pending.cid === 0x0006) {
                  this.smpPackets++;
                  if (conn !== null) conn.smpPackets++;
                } else if (pending.cid === 0x0004) {
                  if (pending.buffer.length >= 1) {
                    this.attPackets++;
                    if (conn !== null) conn.attPackets++;
                    const att = this.parseAttPdu(
                      conn,
                      connectionHandle,
                      aclDirection,
                      pending.buffer,
                      new BinaryReader(pending.buffer, true, FORMAT),
                      0,
                      pending.buffer.length,
                      false,
                      pos,
                    );
                    attOpcode = att.attOpcode;
                    attOpcodeNameValue = att.attOpcodeName;
                    attributeHandle = att.attributeHandle;
                    attRequestOpcode = att.attRequestOpcode;
                    attErrorCode = att.attErrorCode;
                    attMtu = att.attMtu;
                    attValueOffset = att.attValueOffset;
                    attValueBytes = att.attValueBytes;
                    attValueSource = att.attValueSource;
                  } else {
                    this.addDiagnostic(
                      pos,
                      "malformed-att",
                      `Reassembled ATT PDU at offset ${pos} has zero bytes.`,
                    );
                  }
                }
              }
            }
          } else if (aclAvailable >= 4) {
            if (this.pendingReassembly.has(streamKey)) {
              this.abandonPendingStream(
                streamKey,
                "interrupted by a new L2CAP start fragment",
              );
            }
            l2capLength = this.le.u16(payloadOffset + 4);
            l2capCid = this.le.u16(payloadOffset + 6);
            l2capChannel = l2capChannelName(l2capCid);
            const l2capBodyAvailable = aclAvailable - 4;
            l2capFragmented = l2capLength > l2capBodyAvailable;
            if (l2capFragmented) {
              this.fragmentedL2capPackets++;
              if (conn !== null) conn.fragmentedL2capPackets++;
              l2capReassembly = "start";
              if (
                this.pendingReassembly.size <
                  PACKETLOGGER_MAX_REASSEMBLY_STREAMS &&
                this.reassemblyBudget.tryCharge(l2capLength)
              ) {
                const reassemblyBuffer = Buffer.alloc(l2capLength);
                if (l2capBodyAvailable > 0) {
                  this.bytes.copy(
                    reassemblyBuffer,
                    0,
                    payloadOffset + 8,
                    payloadOffset + 8 + l2capBodyAvailable,
                  );
                }
                const pending: PendingL2capStream = {
                  startOffset: pos,
                  cid: l2capCid,
                  channel: l2capChannel,
                  expectedLength: l2capLength,
                  buffer: reassemblyBuffer,
                  receivedBytes: l2capBodyAvailable,
                  fragmentCount: 1,
                  listedRecordIndex: null,
                };
                this.pendingReassembly.set(streamKey, pending);
                startedPendingStream = pending;
              } else {
                this.reportTrackingLimit(pos, "L2CAP reassembly streams");
                if (l2capCid === 0x0004) unreassembledAttFragment = true;
              }
            } else if (l2capCid === 0x0006) {
              this.smpPackets++;
              if (conn !== null) conn.smpPackets++;
            } else if (l2capCid === 0x0004) {
              const attStart = payloadOffset + 8;
              const attAvailable = Math.min(l2capLength, l2capBodyAvailable);
              if (attAvailable >= 1) {
                this.attPackets++;
                if (conn !== null) conn.attPackets++;
                const att = this.parseAttPdu(
                  conn,
                  connectionHandle,
                  aclDirection,
                  this.bytes,
                  this.le,
                  attStart,
                  attAvailable,
                  true,
                  pos,
                );
                attOpcode = att.attOpcode;
                attOpcodeNameValue = att.attOpcodeName;
                attributeHandle = att.attributeHandle;
                attRequestOpcode = att.attRequestOpcode;
                attErrorCode = att.attErrorCode;
                attMtu = att.attMtu;
                attValueOffset = att.attValueOffset;
                attValueBytes = att.attValueBytes;
                attValueSource = att.attValueSource;
              } else {
                this.addDiagnostic(
                  pos,
                  "malformed-att",
                  `ATT PDU at offset ${pos} has zero bytes.`,
                );
              }
            }
          } else if (aclAvailable > 0) {
            this.addDiagnostic(
              pos,
              "malformed-l2cap",
              `First ACL fragment at offset ${pos} has ${aclAvailable} bytes (fewer than 4-byte L2CAP header).`,
            );
          }
        }
      }

      const matchesFilter =
        (!this.attOnly || l2capCid === 0x0004) &&
        (this.connectionFilter === undefined ||
          connectionHandle === this.connectionFilter) &&
        (this.attributeFilter === undefined ||
          attributeHandle === this.attributeFilter);

      if (matchesFilter) {
        const matchedOrdinal = this.matchedRecords;
        this.matchedRecords++;
        if (
          matchedOrdinal >= this.offset &&
          this.listedRecords.length < this.maxRecords
        ) {
          let attValueHex: string | undefined;
          let attValueStatus:
            | "decoded"
            | "byte-budget-exceeded"
            | "fragmented"
            | undefined;
          if (
            this.maxAttPayloadBytes !== undefined &&
            attValueSource !== undefined &&
            attValueSource.length > 0
          ) {
            if (
              this.attPayloadBudget !== null &&
              this.attPayloadBudget.tryCharge(attValueSource.length)
            ) {
              attValueHex = attValueSource.toString("hex");
              attValueStatus = "decoded";
              this.attPayloadsExtracted++;
            } else {
              attValueStatus = "byte-budget-exceeded";
              this.attPayloadsOmittedBudget++;
            }
          } else if (
            this.maxAttPayloadBytes !== undefined &&
            unreassembledAttFragment
          ) {
            attValueStatus = "fragmented";
            this.attPayloadsFragmented++;
          }
          const listedIndex = this.listedRecords.length;
          this.listedRecords.push({
            ordinal,
            file_offset: pos,
            record_bytes: recordBytes,
            payload_offset: payloadOffset,
            payload_bytes: payloadBytes,
            timestamp_seconds: seconds,
            timestamp_microseconds: microseconds,
            packet_type: packetType,
            packet_type_code:
              packetTypeCode === null ? null : formatHex(packetTypeCode),
            direction,
            ...(hciOpcode === undefined ? {} : { hci_opcode: hciOpcode }),
            ...(hciEventCode === undefined
              ? {}
              : { hci_event_code: hciEventCode }),
            ...(hciLeSubeventCode === undefined
              ? {}
              : { hci_le_subevent_code: hciLeSubeventCode }),
            ...(connectionHandle === undefined
              ? {}
              : { connection_handle: connectionHandle }),
            ...(aclPbFlag === undefined ? {} : { acl_pb_flag: aclPbFlag }),
            ...(l2capLength === undefined ? {} : { l2cap_length: l2capLength }),
            ...(l2capCid === undefined ? {} : { l2cap_cid: l2capCid }),
            ...(l2capChannel === undefined
              ? {}
              : { l2cap_channel: l2capChannel }),
            ...(l2capFragmented === undefined
              ? {}
              : { l2cap_fragmented: l2capFragmented }),
            ...(l2capReassembly === undefined
              ? {}
              : { l2cap_reassembly: l2capReassembly }),
            ...(l2capFragmentCount === undefined
              ? {}
              : { l2cap_fragment_count: l2capFragmentCount }),
            ...(attOpcode === undefined ? {} : { att_opcode: attOpcode }),
            ...(attOpcodeNameValue === undefined
              ? {}
              : { att_opcode_name: attOpcodeNameValue }),
            ...(attributeHandle === undefined
              ? {}
              : { attribute_handle: attributeHandle }),
            ...(attRequestOpcode === undefined
              ? {}
              : { att_request_opcode: attRequestOpcode }),
            ...(attErrorCode === undefined
              ? {}
              : { att_error_code: attErrorCode }),
            ...(attMtu === undefined ? {} : { att_mtu: attMtu }),
            ...(attValueOffset === undefined
              ? {}
              : { att_value_offset: attValueOffset }),
            ...(attValueBytes === undefined
              ? {}
              : { att_value_bytes: attValueBytes }),
            ...(attValueStatus === undefined
              ? {}
              : { att_value_status: attValueStatus }),
            ...(attValueHex === undefined
              ? {}
              : { att_value_hex: attValueHex }),
          });
          if (startedPendingStream !== null) {
            startedPendingStream.listedRecordIndex = listedIndex;
          }
        }
      }

      pos += recordBytes;
    }

    this.flushPendingStreamsAtEof();

    const status =
      damaged || this.totalDiagnostics > 0
        ? "partial"
        : "complete-within-scope";
    return this.buildResult(byteOrder, status);
  }

  buildResult(
    byteOrder: "big-endian" | "little-endian" | null,
    baseStatus: "complete-within-scope" | "partial" | "not-decoded",
  ): PacketLoggerCapture {
    for (const conn of this.connections.values()) {
      if (conn.deviceName === null && conn.peerAddress !== null) {
        const adv = this.advertisers.get(conn.peerAddress);
        const firstName = adv?.names[0];
        if (firstName !== undefined) conn.deviceName = firstName;
      }
    }

    const sortedPacketTypes = [...this.packetTypeCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0] - b[0])
      .map(([code, entry]) => ({
        packet_type: entry.packetType,
        packet_type_code: formatHex(code),
        direction: entry.direction,
        count: entry.count,
      }));

    const allConnections = [...this.connections.values()].sort(
      (a, b) =>
        b.attPackets +
          b.aclTxPackets +
          b.aclRxPackets -
          (a.attPackets + a.aclTxPackets + a.aclRxPackets) ||
        a.connectionHandle - b.connectionHandle,
    );
    const boundedConnections = boundedList(
      allConnections,
      PACKETLOGGER_MAX_CONNECTIONS,
    );
    const listedConnections = boundedConnections.items.map((conn) => ({
      connection_handle: conn.connectionHandle,
      peer_address: conn.peerAddress,
      peer_address_type: conn.peerAddressType,
      device_name: conn.deviceName,
      acl_tx_packets: conn.aclTxPackets,
      acl_rx_packets: conn.aclRxPackets,
      att_packets: conn.attPackets,
      smp_packets: conn.smpPackets,
      fragmented_l2cap_packets: conn.fragmentedL2capPackets,
      client_rx_mtu: conn.clientRxMtu,
      server_rx_mtu: conn.serverRxMtu,
      encryption_enabled: conn.encryptionEnabled,
      disconnect_reasons: conn.disconnectReasons,
    }));

    const allServices = [...this.services.values()].sort(
      (a, b) =>
        a.connectionHandle - b.connectionHandle ||
        a.startHandle - b.startHandle,
    );
    const boundedServices = boundedList(
      allServices,
      PACKETLOGGER_MAX_DISCOVERED_SERVICES,
    );
    const listedServices = boundedServices.items.map((svc) => ({
      connection_handle: svc.connectionHandle,
      start_handle: svc.startHandle,
      end_handle: svc.endHandle,
      uuid: svc.uuid,
      service_kind: svc.serviceKind,
    }));

    const allCharacteristics = [...this.characteristics.values()].sort(
      (a, b) =>
        a.connectionHandle - b.connectionHandle ||
        a.valueHandle - b.valueHandle,
    );
    const boundedCharacteristics = boundedList(
      allCharacteristics,
      PACKETLOGGER_MAX_DISCOVERED_CHARACTERISTICS,
    );
    const listedCharacteristics = boundedCharacteristics.items.map((ch) => ({
      connection_handle: ch.connectionHandle,
      declaration_handle: ch.declarationHandle,
      value_handle: ch.valueHandle,
      properties_mask: formatHex(ch.propertiesMask),
      properties: decodeGattProperties(ch.propertiesMask),
      uuid: ch.uuid,
    }));

    const allDescriptors = [...this.descriptors.values()].sort(
      (a, b) => a.connectionHandle - b.connectionHandle || a.handle - b.handle,
    );
    const boundedDescriptors = boundedList(
      allDescriptors,
      PACKETLOGGER_MAX_DISCOVERED_DESCRIPTORS,
    );
    const listedDescriptors = boundedDescriptors.items.map((desc) => ({
      connection_handle: desc.connectionHandle,
      handle: desc.handle,
      uuid: desc.uuid,
    }));

    const allAttRoutes = [...this.attRoutes.values()].sort(
      (a, b) =>
        b.packets - a.packets ||
        a.connectionHandle - b.connectionHandle ||
        a.attributeHandle - b.attributeHandle ||
        a.attOpcode - b.attOpcode,
    );
    const boundedAttRoutes = boundedList(
      allAttRoutes,
      PACKETLOGGER_MAX_ATT_ROUTES,
    );
    const listedAttRoutes = boundedAttRoutes.items.map((route) => ({
      connection_handle: route.connectionHandle,
      attribute_handle: route.attributeHandle,
      uuid: this.lookupHandleUuid(
        route.connectionHandle,
        route.attributeHandle,
      ),
      direction: route.direction,
      att_opcode: formatHex(route.attOpcode),
      att_opcode_name: route.attOpcodeName,
      packets: route.packets,
      total_value_bytes: route.totalValueBytes,
    }));

    const allAdvertisers = [...this.advertisers.values()].sort(
      (a, b) =>
        b.reports - a.reports || compareUnicodeCodePoints(a.address, b.address),
    );
    const boundedAdvertisers = boundedList(
      allAdvertisers,
      PACKETLOGGER_MAX_ADVERTISED_DEVICES,
    );
    const listedAdvertisers = boundedAdvertisers.items.map((adv) => ({
      address: adv.address,
      address_type: adv.addressType,
      names: adv.names,
      service_uuids: adv.serviceUuids,
      reports: adv.reports,
      last_rssi: adv.lastRssi,
    }));

    const listingTruncated =
      boundedConnections.omitted > 0 ||
      boundedServices.omitted > 0 ||
      boundedCharacteristics.omitted > 0 ||
      boundedDescriptors.omitted > 0 ||
      boundedAttRoutes.omitted > 0 ||
      boundedAdvertisers.omitted > 0;
    if (listingTruncated) {
      this.addDiagnostic(
        null,
        "listing-limit-reached",
        "One or more summary inventories exceeded the inline listing cap; exact totals remain in summary.",
      );
    }

    const nextOffset =
      this.offset + this.listedRecords.length < this.matchedRecords
        ? this.offset + this.listedRecords.length
        : null;

    const status =
      baseStatus === "not-decoded"
        ? "not-decoded"
        : listingTruncated || this.totalDiagnostics > 0
          ? "partial"
          : "complete-within-scope";

    const limitations: string[] = [
      "Apple PacketLogger recordings carry no file checksums; alterations that preserve record framing cannot be detected.",
      "BLE link-layer encryption, DTLS, and application payloads are not decrypted; only cleartext HCI, L2CAP, and ATT fields present in the recording are decoded.",
      `Multi-packet L2CAP PDUs are reassembled per connection handle and direction within bounded memory (${PACKETLOGGER_MAX_REASSEMBLY_STREAMS} concurrent streams, ${PACKETLOGGER_MAX_REASSEMBLY_BYTES} bytes); incomplete, interrupted, or orphan ACL fragments remain undecoded and reported in diagnostics.`,
      "GATT service, characteristic, and descriptor UUID mappings reflect only discovery responses recorded in this file; handles used without prior discovery in the recording remain unmapped (uuid: null).",
      "Recorded observations are historical and do not perform live Bluetooth scanning or device communication.",
    ];
    if (this.maxAttPayloadBytes === undefined) {
      limitations.push(
        "ATT attribute value bytes are not extracted inline unless max_att_payload_bytes is set; use att_value_offset and att_value_bytes to locate them.",
      );
    }

    return {
      capture_id: `packetlogger_${sha256Hex(`packetlogger\u0000${this.artifact.sha256}`)}`,
      format: "packetlogger",
      artifact: this.artifact,
      byte_order: byteOrder,
      time_range:
        this.earliest === null || this.latest === null
          ? null
          : {
              earliest: {
                seconds: this.earliest.seconds,
                microseconds: this.earliest.microseconds,
                derived_utc: formatUtc(
                  this.earliest.seconds,
                  this.earliest.microseconds,
                ),
              },
              latest: {
                seconds: this.latest.seconds,
                microseconds: this.latest.microseconds,
                derived_utc: formatUtc(
                  this.latest.seconds,
                  this.latest.microseconds,
                ),
              },
            },
      packet_type_counts: sortedPacketTypes,
      connections: listedConnections,
      discovered_services: listedServices,
      discovered_characteristics: listedCharacteristics,
      discovered_descriptors: listedDescriptors,
      att_handle_activity: listedAttRoutes,
      advertised_devices: listedAdvertisers,
      records: this.listedRecords,
      page: {
        offset: this.offset,
        limit: this.maxRecords,
        returned: this.listedRecords.length,
        total: this.matchedRecords,
        next_offset: nextOffset,
      },
      diagnostics: this.diagnostics,
      summary: {
        records: this.totalRecords,
        matched_records: this.matchedRecords,
        hci_commands: this.hciCommands,
        hci_events: this.hciEvents,
        acl_tx: this.aclTx,
        acl_rx: this.aclRx,
        att_packets: this.attPackets,
        smp_packets: this.smpPackets,
        fragmented_l2cap_packets: this.fragmentedL2capPackets,
        reassembled_l2cap_pdus: this.reassembledL2capPdus,
        connections: this.totalConnections,
        advertised_devices: this.totalAdvertisers,
        discovered_services: this.totalServices,
        discovered_characteristics: this.totalCharacteristics,
        discovered_descriptors: this.totalDescriptors,
        att_handle_routes: this.totalAttRoutes,
        diagnostics: this.totalDiagnostics,
      },
      source_coverage: {
        scope: "hci-l2cap-att",
        status,
        examined_bytes: this.examinedBytes,
        att_payloads:
          this.maxAttPayloadBytes === undefined
            ? "not-extracted"
            : {
                scope: "att-values-on-page",
                extracted: this.attPayloadsExtracted,
                omitted_budget: this.attPayloadsOmittedBudget,
                fragmented: this.attPayloadsFragmented,
                max_att_payload_bytes: this.maxAttPayloadBytes,
              },
        encryption: "not-decrypted",
        live_capture: "not-performed",
      },
      limitations,
    };
  }
}

export function* parsePacketLoggerSteps(
  bytes: Buffer,
  artifact: PacketLoggerArtifact,
  options: ParsePacketLoggerOptions = {},
): Generator<void, PacketLoggerCapture> {
  const parser = new PacketLoggerParser(bytes, artifact, options);
  return yield* parser.run();
}

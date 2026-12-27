import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";
import {
  PACKETLOGGER_DIRECTIONS,
  PACKETLOGGER_PACKET_TYPES,
} from "./packetLoggerFormat.js";

export const PACKETLOGGER_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const PACKETLOGGER_MAX_RECORDS = 20_000;
export const PACKETLOGGER_MAX_ATT_PAYLOAD_BYTES = 1024 * 1024;
export const PACKETLOGGER_MAX_CONNECTIONS = 1_000;
export const PACKETLOGGER_MAX_ADVERTISED_DEVICES = 1_000;
export const PACKETLOGGER_MAX_DISCOVERED_SERVICES = 4_096;
export const PACKETLOGGER_MAX_DISCOVERED_CHARACTERISTICS = 4_096;
export const PACKETLOGGER_MAX_DISCOVERED_DESCRIPTORS = 4_096;
export const PACKETLOGGER_MAX_ATT_ROUTES = 4_096;
export const PACKETLOGGER_MAX_DIAGNOSTICS = 1_000;
export const PACKETLOGGER_MAX_TRACKED = 100_000;
export const PACKETLOGGER_MAX_DISCONNECT_REASONS_PER_CONNECTION = 32;
export const PACKETLOGGER_MAX_NAMES_PER_ADVERTISER = 8;
export const PACKETLOGGER_MAX_UUIDS_PER_ADVERTISER = 32;
export const PACKETLOGGER_MAX_TEXT_CHARACTERS = 1024 * 1024;
export const PACKETLOGGER_MAX_REASSEMBLY_STREAMS = 1_024;
export const PACKETLOGGER_MAX_REASSEMBLY_BYTES = 4 * 1024 * 1024;
export const PACKETLOGGER_OPERATION = "inspect_packetlogger" as const;
export const PACKETLOGGER_PROVIDER = {
  id: "rea-packetlogger",
  name: "REA offline Apple PacketLogger BLE/HCI capture inspector",
  version: "1",
} as const;

export const packetLoggerArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});
export type PacketLoggerArtifact = z.output<typeof packetLoggerArtifactSchema>;

const countSchema = z.int().nonnegative();
const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);
const lowerHexBytesSchema = z.string().regex(/^([0-9a-f]{2})*$/u);
const bleAddressSchema = z.string().regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/u);
const bleUuidSchema = z
  .string()
  .regex(
    /^(0x[0-9a-f]{4}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u,
  );
const connectionHandleSchema = z.int().min(0).max(0x0fff);
const attributeHandleSchema = z.int().min(0).max(0xffff);

const peerAddressTypeSchema = z.enum([
  "public",
  "random",
  "public-identity",
  "random-identity",
  "unknown",
]);

const aclPbFlagSchema = z.enum([
  "first-non-flushable",
  "continuing-fragment",
  "first-flushable",
  "complete-pdu",
]);

const l2capChannelSchema = z.enum([
  "att",
  "smp",
  "l2cap-signaling",
  "le-l2cap-signaling",
  "dynamic-or-unknown",
]);

const attOpcodeNameSchema = z.enum([
  "error-response",
  "exchange-mtu-request",
  "exchange-mtu-response",
  "find-information-request",
  "find-information-response",
  "find-by-type-value-request",
  "find-by-type-value-response",
  "read-by-type-request",
  "read-by-type-response",
  "read-request",
  "read-response",
  "read-blob-request",
  "read-blob-response",
  "read-multiple-request",
  "read-multiple-response",
  "read-by-group-type-request",
  "read-by-group-type-response",
  "write-request",
  "write-response",
  "prepare-write-request",
  "prepare-write-response",
  "execute-write-request",
  "execute-write-response",
  "read-multiple-variable-request",
  "read-multiple-variable-response",
  "multiple-handle-value-notification",
  "handle-value-notification",
  "handle-value-indication",
  "handle-value-confirmation",
  "write-command",
  "signed-write-command",
  "unknown",
]);

const gattPropertySchema = z.enum([
  "broadcast",
  "read",
  "write-without-response",
  "write",
  "notify",
  "indicate",
  "authenticated-signed-writes",
  "extended-properties",
]);

const recordTimeSchema = z.strictObject({
  seconds: countSchema,
  microseconds: z.int().min(0).max(999_999),
  derived_utc: z.string().nullable(),
});

const packetTypeCountSchema = z.strictObject({
  packet_type: z.enum(PACKETLOGGER_PACKET_TYPES),
  packet_type_code: hexSchema,
  direction: z.enum(PACKETLOGGER_DIRECTIONS),
  count: countSchema,
});

const connectionSchema = z.strictObject({
  connection_handle: connectionHandleSchema,
  peer_address: bleAddressSchema.nullable(),
  peer_address_type: peerAddressTypeSchema.nullable(),
  device_name: z.string().nullable(),
  acl_tx_packets: countSchema,
  acl_rx_packets: countSchema,
  att_packets: countSchema,
  smp_packets: countSchema,
  fragmented_l2cap_packets: countSchema,
  client_rx_mtu: z.int().positive().nullable(),
  server_rx_mtu: z.int().positive().nullable(),
  encryption_enabled: z.boolean().nullable(),
  disconnect_reasons: z.array(hexSchema),
});

const discoveredServiceSchema = z.strictObject({
  connection_handle: connectionHandleSchema,
  start_handle: attributeHandleSchema,
  end_handle: attributeHandleSchema,
  uuid: bleUuidSchema,
  service_kind: z.enum(["primary", "secondary"]),
});

const discoveredCharacteristicSchema = z.strictObject({
  connection_handle: connectionHandleSchema,
  declaration_handle: attributeHandleSchema,
  value_handle: attributeHandleSchema,
  properties_mask: hexSchema,
  properties: z.array(gattPropertySchema),
  uuid: bleUuidSchema,
});

const discoveredDescriptorSchema = z.strictObject({
  connection_handle: connectionHandleSchema,
  handle: attributeHandleSchema,
  uuid: bleUuidSchema,
});

const attHandleActivitySchema = z.strictObject({
  connection_handle: connectionHandleSchema,
  attribute_handle: attributeHandleSchema,
  uuid: bleUuidSchema.nullable(),
  direction: z.enum(["host-to-controller", "controller-to-host"]),
  att_opcode: hexSchema,
  att_opcode_name: attOpcodeNameSchema,
  packets: countSchema,
  total_value_bytes: countSchema,
});

const advertisedDeviceSchema = z.strictObject({
  address: bleAddressSchema,
  address_type: peerAddressTypeSchema,
  names: z.array(z.string()),
  service_uuids: z.array(bleUuidSchema),
  reports: countSchema,
  last_rssi: z.int().min(-128).max(127).nullable(),
});

const packetRecordSchema = z.strictObject({
  ordinal: countSchema,
  file_offset: countSchema,
  record_bytes: countSchema,
  payload_offset: countSchema,
  payload_bytes: countSchema,
  timestamp_seconds: countSchema,
  timestamp_microseconds: z.int().min(0).max(999_999),
  packet_type: z.enum(PACKETLOGGER_PACKET_TYPES),
  packet_type_code: hexSchema.nullable(),
  direction: z.enum(PACKETLOGGER_DIRECTIONS),
  hci_opcode: hexSchema.optional(),
  hci_event_code: hexSchema.optional(),
  hci_le_subevent_code: hexSchema.optional(),
  connection_handle: connectionHandleSchema.optional(),
  acl_pb_flag: aclPbFlagSchema.optional(),
  l2cap_length: countSchema.optional(),
  l2cap_cid: attributeHandleSchema.optional(),
  l2cap_channel: l2capChannelSchema.optional(),
  l2cap_fragmented: z.boolean().optional(),
  l2cap_reassembly: z
    .enum(["start", "continuation", "reassembled", "orphan"])
    .optional(),
  l2cap_fragment_count: z.int().min(2).optional(),
  att_opcode: hexSchema.optional(),
  att_opcode_name: attOpcodeNameSchema.optional(),
  attribute_handle: attributeHandleSchema.optional(),
  att_request_opcode: hexSchema.optional(),
  att_error_code: hexSchema.optional(),
  att_mtu: countSchema.optional(),
  att_value_offset: countSchema.optional(),
  att_value_bytes: countSchema.optional(),
  att_value_status: z
    .enum(["decoded", "byte-budget-exceeded", "fragmented"])
    .optional(),
  att_value_hex: lowerHexBytesSchema.optional(),
});

const diagnosticCodeSchema = z.enum([
  "not-a-packetlogger-file",
  "truncated-record",
  "malformed-record",
  "unknown-packet-type",
  "malformed-acl",
  "malformed-l2cap",
  "malformed-att",
  "fragmented-l2cap",
  "tracking-limit-reached",
  "listing-limit-reached",
  "diagnostic-limit-reached",
]);

export type PacketLoggerDiagnosticCode = z.output<typeof diagnosticCodeSchema>;
export type PacketLoggerAttOpcodeName = z.output<typeof attOpcodeNameSchema>;
export type PacketLoggerPeerAddressType = z.output<
  typeof peerAddressTypeSchema
>;
export type PacketLoggerGattProperty = z.output<typeof gattPropertySchema>;
export type PacketLoggerRecord = z.output<typeof packetRecordSchema>;

export const packetLoggerSchema = z.strictObject({
  capture_id: prefixedDigestSchema("packetlogger"),
  format: z.literal("packetlogger"),
  artifact: packetLoggerArtifactSchema,
  byte_order: z.enum(["big-endian", "little-endian"]).nullable(),
  time_range: z
    .strictObject({
      earliest: recordTimeSchema,
      latest: recordTimeSchema,
    })
    .nullable(),
  packet_type_counts: z.array(packetTypeCountSchema),
  connections: z.array(connectionSchema),
  discovered_services: z.array(discoveredServiceSchema),
  discovered_characteristics: z.array(discoveredCharacteristicSchema),
  discovered_descriptors: z.array(discoveredDescriptorSchema),
  att_handle_activity: z.array(attHandleActivitySchema),
  advertised_devices: z.array(advertisedDeviceSchema),
  records: z.array(packetRecordSchema),
  page: z.strictObject({
    offset: countSchema,
    limit: z.int().positive(),
    returned: countSchema,
    total: countSchema,
    next_offset: countSchema.nullable(),
  }),
  diagnostics: z.array(
    z.strictObject({
      offset: countSchema.nullable(),
      code: diagnosticCodeSchema,
      message: z.string(),
    }),
  ),
  summary: z.strictObject({
    records: countSchema,
    matched_records: countSchema,
    hci_commands: countSchema,
    hci_events: countSchema,
    acl_tx: countSchema,
    acl_rx: countSchema,
    att_packets: countSchema,
    smp_packets: countSchema,
    fragmented_l2cap_packets: countSchema,
    reassembled_l2cap_pdus: countSchema,
    connections: countSchema,
    advertised_devices: countSchema,
    discovered_services: countSchema,
    discovered_characteristics: countSchema,
    discovered_descriptors: countSchema,
    att_handle_routes: countSchema,
    diagnostics: countSchema,
  }),
  source_coverage: z.strictObject({
    scope: z.literal("hci-l2cap-att"),
    status: z.enum(["complete-within-scope", "partial", "not-decoded"]),
    examined_bytes: countSchema,
    att_payloads: z.union([
      z.literal("not-extracted"),
      z.strictObject({
        scope: z.literal("att-values-on-page"),
        extracted: countSchema,
        omitted_budget: countSchema,
        fragmented: countSchema,
        max_att_payload_bytes: z.int().positive(),
      }),
    ]),
    encryption: z.literal("not-decrypted"),
    live_capture: z.literal("not-performed"),
  }),
  limitations: z.array(z.string()),
});

export type PacketLoggerCapture = z.output<typeof packetLoggerSchema>;

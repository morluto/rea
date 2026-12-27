import { describe, expect, it } from "vitest";
import {
  aclContinuationPayload,
  aclL2capPayload,
  attErrorResponse,
  attHandleValuePdu,
  attReadRequest,
  attReadResponse,
  bleWearablePacketLoggerFixture,
  encodePacketLoggerRecord,
  fragmentedBleWearablePacketLoggerFixture,
  hciCommandPayload,
  hciDisconnectionComplete,
  hciLeConnectionComplete,
  packetLoggerStream,
  splitL2capIntoAclFragments,
} from "../../../tests/fixtures/packetLogger.js";
import { packetLoggerSchema } from "./packetLogger.js";
import { hasPacketLoggerHeader } from "./packetLoggerFormat.js";
import {
  parsePacketLoggerSteps,
  type ParsePacketLoggerOptions,
} from "./packetLoggerParser.js";

const parsePacketLogger = (
  bytes: Buffer,
  artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  },
  options: ParsePacketLoggerOptions = {},
) => {
  const steps = parsePacketLoggerSteps(bytes, artifact, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

const artifactFor = (bytes: Buffer, path = "/captures/ble.pklg") => ({
  path,
  sha256: "a".repeat(64),
  bytes: bytes.length,
});

describe("parsePacketLogger", () => {
  it.each(["big-endian", "little-endian"] as const)(
    "decodes %s PacketLogger captures with GATT discovery and ATT traffic",
    (byteOrder) => {
      const bytes = bleWearablePacketLoggerFixture(byteOrder);
      const parsed = packetLoggerSchema.parse(
        parsePacketLogger(bytes, artifactFor(bytes)),
      );
      expect(parsed.byte_order).toBe(byteOrder);
      expect(parsed.source_coverage).toMatchObject({
        scope: "hci-l2cap-att",
        status: "complete-within-scope",
        examined_bytes: bytes.length,
        att_payloads: "not-extracted",
        encryption: "not-decrypted",
        live_capture: "not-performed",
      });
      expect(parsed.summary).toMatchObject({
        records: 12,
        matched_records: 12,
        hci_events: 3,
        acl_tx: 4,
        acl_rx: 5,
        att_packets: 9,
        connections: 1,
        advertised_devices: 1,
        discovered_services: 1,
        discovered_characteristics: 2,
        discovered_descriptors: 1,
        diagnostics: 0,
      });
      expect(parsed.advertised_devices[0]).toMatchObject({
        address: "AA:BB:CC:DD:EE:FF",
        address_type: "random",
        names: ["Wearable Band"],
        service_uuids: ["0xfd62"],
        reports: 1,
        last_rssi: -58,
      });
      expect(parsed.connections[0]).toMatchObject({
        connection_handle: 0x0040,
        peer_address: "AA:BB:CC:DD:EE:FF",
        device_name: "Wearable Band",
        client_rx_mtu: 247,
        server_rx_mtu: 247,
        encryption_enabled: true,
        att_packets: 9,
      });
      expect(parsed.discovered_services).toEqual([
        {
          connection_handle: 0x0040,
          start_handle: 0x0040,
          end_handle: 0x0046,
          uuid: "abbaff00-e56a-484c-b832-8b17cf6cbfe8",
          service_kind: "primary",
        },
      ]);
      expect(parsed.discovered_characteristics).toMatchObject([
        {
          connection_handle: 0x0040,
          declaration_handle: 0x0041,
          value_handle: 0x0042,
          properties_mask: "0x04",
          properties: ["write-without-response"],
          uuid: "abbaff01-e56a-484c-b832-8b17cf6cbfe8",
        },
        {
          connection_handle: 0x0040,
          declaration_handle: 0x0043,
          value_handle: 0x0044,
          properties_mask: "0x10",
          properties: ["notify"],
          uuid: "abbaff02-e56a-484c-b832-8b17cf6cbfe8",
        },
      ]);
      expect(parsed.discovered_descriptors).toEqual([
        {
          connection_handle: 0x0040,
          handle: 0x0045,
          uuid: "0x2902",
        },
      ]);
      expect(parsed.att_handle_activity).toEqual([
        {
          connection_handle: 0x0040,
          attribute_handle: 0x0042,
          uuid: "abbaff01-e56a-484c-b832-8b17cf6cbfe8",
          direction: "host-to-controller",
          att_opcode: "0x52",
          att_opcode_name: "write-command",
          packets: 1,
          total_value_bytes: 1,
        },
        {
          connection_handle: 0x0040,
          attribute_handle: 0x0044,
          uuid: "abbaff02-e56a-484c-b832-8b17cf6cbfe8",
          direction: "controller-to-host",
          att_opcode: "0x1b",
          att_opcode_name: "handle-value-notification",
          packets: 1,
          total_value_bytes: 5,
        },
      ]);
      expect(parsed.records[10]?.att_value_hex).toBeUndefined();
      expect(parsed.records[10]?.att_value_bytes).toBe(1);
    },
  );

  it("extracts bounded ATT value hex when opted in and filters/pages cleanly", () => {
    const bytes = bleWearablePacketLoggerFixture("big-endian");
    const filtered = packetLoggerSchema.parse(
      parsePacketLogger(bytes, artifactFor(bytes), {
        attOnly: true,
        connectionHandle: 0x0040,
        attributeHandle: 0x0044,
        maxAttPayloadBytes: 3,
      }),
    );
    expect(filtered.summary.records).toBe(12);
    expect(filtered.summary.matched_records).toBe(1);
    expect(filtered.page).toEqual({
      offset: 0,
      limit: 20_000,
      returned: 1,
      total: 1,
      next_offset: null,
    });
    expect(filtered.records[0]).toMatchObject({
      attribute_handle: 0x0044,
      att_opcode: "0x1b",
      att_value_bytes: 5,
      att_value_status: "byte-budget-exceeded",
    });
    expect(filtered.records[0]?.att_value_hex).toBeUndefined();
    expect(filtered.source_coverage.att_payloads).toEqual({
      scope: "att-values-on-page",
      extracted: 0,
      omitted_budget: 1,
      fragmented: 0,
      max_att_payload_bytes: 3,
    });

    const decoded = packetLoggerSchema.parse(
      parsePacketLogger(bytes, artifactFor(bytes), {
        attOnly: true,
        offset: 7,
        maxRecords: 2,
        maxAttPayloadBytes: 64,
      }),
    );
    expect(decoded.records.map((record) => record.att_value_hex)).toEqual([
      "80",
      "8100002020",
    ]);
    expect(decoded.source_coverage.att_payloads).toEqual({
      scope: "att-values-on-page",
      extracted: 2,
      omitted_budget: 0,
      fragmented: 0,
      max_att_payload_bytes: 64,
    });
  });

  it("records HCI commands, SMP packets, GAP device name reads, errors, disconnections, and L2CAP fragments", () => {
    const baseSec = 1_792_000_100;
    const connHandle = 0x0041;
    const bytes = packetLoggerStream([
      {
        seconds: baseSec,
        microseconds: 10,
        type: 0x00,
        payload: hciCommandPayload(0x200c, Buffer.of(0x01, 0x00)),
      },
      {
        seconds: baseSec,
        microseconds: 20,
        type: 0x01,
        payload: hciLeConnectionComplete({
          connectionHandle: connHandle,
          peerAddress: "11:22:33:44:55:66",
          enhanced: true,
        }),
      },
      {
        seconds: baseSec,
        microseconds: 30,
        type: 0x02,
        payload: aclL2capPayload(connHandle, 0x0006, Buffer.of(0x01, 0x03)),
      },
      {
        seconds: baseSec,
        microseconds: 40,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          Buffer.from("05010300002a", "hex"),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 50,
        type: 0x02,
        payload: aclL2capPayload(connHandle, 0x0004, attReadRequest(0x0003)),
      },
      {
        seconds: baseSec,
        microseconds: 60,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attReadResponse(Buffer.from("Ring Gen3", "utf8")),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 70,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attErrorResponse(0x0a, 0x0070, 0x85),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 80,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attHandleValuePdu(0x52, 0x0042, Buffer.from("01020304", "hex")),
          { declaredL2capLength: 40 },
        ),
      },
      {
        seconds: baseSec,
        microseconds: 90,
        type: 0x01,
        payload: hciDisconnectionComplete(connHandle, 0x13),
      },
    ]);
    const parsed = packetLoggerSchema.parse(
      parsePacketLogger(bytes, artifactFor(bytes), { maxAttPayloadBytes: 64 }),
    );
    expect(parsed.summary).toMatchObject({
      hci_commands: 1,
      smp_packets: 1,
      fragmented_l2cap_packets: 1,
    });
    expect(parsed.records[0]?.hci_opcode).toBe("0x200c");
    expect(parsed.connections[0]).toMatchObject({
      connection_handle: connHandle,
      device_name: "Ring Gen3",
      smp_packets: 1,
      fragmented_l2cap_packets: 1,
      disconnect_reasons: ["0x13"],
    });
    expect(parsed.records[6]).toMatchObject({
      att_opcode: "0x01",
      att_request_opcode: "0x0a",
      attribute_handle: 0x0070,
      att_error_code: "0x85",
    });
    expect(parsed.records[7]).toMatchObject({
      l2cap_fragmented: true,
      l2cap_reassembly: "start",
      att_value_status: "fragmented",
    });
    expect(parsed.diagnostics.map((d) => d.code)).toContain("fragmented-l2cap");
    expect(parsed.source_coverage.status).toBe("partial");
  });

  it("reassembles interleaved TX and RX multi-fragment L2CAP PDUs and decodes GATT discovery and ATT hex", () => {
    const { bytes, txPayloadHex, rxPayloadHex } =
      fragmentedBleWearablePacketLoggerFixture("big-endian");
    const parsed = packetLoggerSchema.parse(
      parsePacketLogger(bytes, artifactFor(bytes), { maxAttPayloadBytes: 256 }),
    );
    expect(parsed.source_coverage).toMatchObject({
      scope: "hci-l2cap-att",
      status: "complete-within-scope",
      att_payloads: {
        scope: "att-values-on-page",
        extracted: 2,
        omitted_budget: 0,
        fragmented: 0,
        max_att_payload_bytes: 256,
      },
    });
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.summary).toMatchObject({
      reassembled_l2cap_pdus: 3,
      att_packets: 4,
      discovered_characteristics: 2,
      att_handle_routes: 2,
    });
    expect(parsed.connections[0]).toMatchObject({
      connection_handle: 0x0042,
      peer_address: "11:22:33:44:55:66",
      encryption_enabled: true,
    });
    expect(parsed.discovered_characteristics).toEqual([
      expect.objectContaining({
        value_handle: 0x0042,
        uuid: "abbaff01-e56a-484c-b832-8b17cf6cbfe8",
      }),
      expect.objectContaining({
        value_handle: 0x0044,
        uuid: "abbaff02-e56a-484c-b832-8b17cf6cbfe8",
      }),
    ]);
    expect(parsed.att_handle_activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attribute_handle: 0x0042,
          uuid: "abbaff01-e56a-484c-b832-8b17cf6cbfe8",
          att_opcode_name: "write-command",
          total_value_bytes: txPayloadHex.length / 2,
        }),
        expect.objectContaining({
          attribute_handle: 0x0044,
          uuid: "abbaff02-e56a-484c-b832-8b17cf6cbfe8",
          att_opcode_name: "handle-value-notification",
          total_value_bytes: rxPayloadHex.length / 2,
        }),
      ]),
    );
    const txComplete = parsed.records.find(
      (record) =>
        record.l2cap_reassembly === "reassembled" &&
        record.attribute_handle === 0x0042,
    );
    const rxComplete = parsed.records.find(
      (record) =>
        record.l2cap_reassembly === "reassembled" &&
        record.attribute_handle === 0x0044,
    );
    expect(txComplete).toMatchObject({
      l2cap_fragmented: true,
      l2cap_reassembly: "reassembled",
      l2cap_fragment_count: 3,
      att_value_bytes: txPayloadHex.length / 2,
      att_value_status: "decoded",
      att_value_hex: txPayloadHex,
    });
    expect(txComplete?.att_value_offset).toBeUndefined();
    expect(rxComplete).toMatchObject({
      l2cap_fragmented: true,
      l2cap_reassembly: "reassembled",
      l2cap_fragment_count: 3,
      att_value_bytes: rxPayloadHex.length / 2,
      att_value_status: "decoded",
      att_value_hex: rxPayloadHex,
    });
    expect(rxComplete?.att_value_offset).toBeUndefined();
  });

  it("reports orphan, overlong, interrupted, and EOF-truncated L2CAP fragments", () => {
    const baseSec = 1_792_002_000;
    const connHandle = 0x0044;
    const body = attHandleValuePdu(0x1b, 0x0050, Buffer.alloc(16, 0xaa));
    const overlongFrags = splitL2capIntoAclFragments(
      connHandle,
      0x0004,
      body,
      12,
    );
    const oversizedContinuation = aclContinuationPayload(
      connHandle,
      Buffer.concat([overlongFrags[1]!.subarray(4), Buffer.from("ff", "hex")]),
    );
    const bytes = packetLoggerStream([
      {
        seconds: baseSec,
        microseconds: 10,
        type: 0x03,
        payload: aclContinuationPayload(connHandle, Buffer.from("0102", "hex")),
      },
      {
        seconds: baseSec,
        microseconds: 20,
        type: 0x03,
        payload: overlongFrags[0]!,
      },
      {
        seconds: baseSec,
        microseconds: 30,
        type: 0x03,
        payload: oversizedContinuation,
      },
      {
        seconds: baseSec,
        microseconds: 40,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attHandleValuePdu(0x52, 0x0051, Buffer.from("abcd", "hex")),
          { declaredL2capLength: 30 },
        ),
      },
      {
        seconds: baseSec,
        microseconds: 50,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attHandleValuePdu(0x52, 0x0052, Buffer.from("ef", "hex")),
          { declaredL2capLength: 20 },
        ),
      },
    ]);
    const parsed = packetLoggerSchema.parse(
      parsePacketLogger(bytes, artifactFor(bytes), { maxAttPayloadBytes: 64 }),
    );
    expect(parsed.records[0]).toMatchObject({
      l2cap_fragmented: true,
      l2cap_reassembly: "orphan",
    });
    expect(parsed.records[2]).toMatchObject({
      l2cap_reassembly: "reassembled",
      attribute_handle: 0x0050,
      att_value_status: "decoded",
    });
    expect(parsed.records[3]?.att_value_status).toBe("fragmented");
    expect(parsed.records[4]?.att_value_status).toBe("fragmented");
    expect(parsed.diagnostics.map((d) => d.code)).toEqual([
      "fragmented-l2cap",
      "malformed-l2cap",
      "fragmented-l2cap",
      "fragmented-l2cap",
    ]);
    expect(parsed.source_coverage.status).toBe("partial");
  });

  it("handles truncated captures, unknown packet types, and non-PacketLogger files safely", () => {
    const nonPklg = Buffer.from("not a packetlogger capture at all", "utf8");
    const rejected = packetLoggerSchema.parse(
      parsePacketLogger(nonPklg, artifactFor(nonPklg)),
    );
    expect(rejected.byte_order).toBeNull();
    expect(rejected.source_coverage.status).toBe("not-decoded");
    expect(rejected.diagnostics[0]?.code).toBe("not-a-packetlogger-file");

    const good = bleWearablePacketLoggerFixture("big-endian");
    const truncated = good.subarray(0, good.length - 3);
    const partial = packetLoggerSchema.parse(
      parsePacketLogger(truncated, artifactFor(truncated)),
    );
    expect(partial.summary.records).toBe(11);
    expect(partial.source_coverage.status).toBe("partial");
    expect(partial.diagnostics.map((d) => d.code)).toEqual([
      "truncated-record",
    ]);

    const withUnknown = Buffer.concat([
      encodePacketLoggerRecord({
        seconds: 1_792_000_000,
        microseconds: 100,
        type: 0xfc,
        payload: Buffer.from("note", "utf8"),
      }),
      encodePacketLoggerRecord({
        seconds: 1_792_000_001,
        microseconds: 200,
        type: 0x77,
        payload: Buffer.of(1, 2, 3),
      }),
    ]);
    const unknownParsed = packetLoggerSchema.parse(
      parsePacketLogger(withUnknown, artifactFor(withUnknown)),
    );
    expect(unknownParsed.records[1]?.packet_type).toBe("unknown");
    expect(unknownParsed.diagnostics.map((d) => d.code)).toEqual([
      "unknown-packet-type",
    ]);
  });

  it("yields cooperatively across large captures via parsePacketLoggerSteps", () => {
    const records = Array.from({ length: 2100 }, (_, index) => ({
      seconds: 1_792_000_000 + index,
      microseconds: 0,
      type: 0xfc,
      payload: Buffer.of(index & 0xff),
    }));
    const bytes = packetLoggerStream(records);
    const steps = parsePacketLoggerSteps(bytes, artifactFor(bytes), {
      maxRecords: 5,
    });
    let yields = 0;
    let step = steps.next();
    while (!step.done) {
      yields++;
      step = steps.next();
    }
    expect(yields).toBeGreaterThanOrEqual(1);
    expect(step.value.summary.records).toBe(2100);
    expect(step.value.records).toHaveLength(5);
    expect(step.value.page.next_offset).toBe(5);
  });

  it("strictly recognizes PacketLogger prefixes without false positives on non-pklg inputs", () => {
    expect(
      hasPacketLoggerHeader(bleWearablePacketLoggerFixture("big-endian")),
    ).toBe(true);
    expect(
      hasPacketLoggerHeader(bleWearablePacketLoggerFixture("little-endian")),
    ).toBe(true);
    expect(hasPacketLoggerHeader(Buffer.alloc(64))).toBe(false);
    expect(hasPacketLoggerHeader(Buffer.from("Hello, world! 1234567890"))).toBe(
      false,
    );
    expect(
      hasPacketLoggerHeader(
        Buffer.from("7f454c46020101000000000000000000", "hex"),
      ),
    ).toBe(false);
  });
});

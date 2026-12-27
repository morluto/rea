export interface PacketLoggerFixtureRecord {
  readonly seconds: number;
  readonly microseconds: number;
  readonly type: number;
  readonly payload: Buffer;
}

export const encodePacketLoggerRecord = (
  record: PacketLoggerFixtureRecord,
  byteOrder: "big-endian" | "little-endian" = "big-endian",
): Buffer => {
  const length = 9 + record.payload.length;
  const header = Buffer.alloc(13);
  if (byteOrder === "big-endian") {
    header.writeUInt32BE(length, 0);
    header.writeUInt32BE(record.seconds, 4);
    header.writeUInt32BE(record.microseconds, 8);
  } else {
    header.writeUInt32LE(length, 0);
    header.writeUInt32LE(record.seconds, 4);
    header.writeUInt32LE(record.microseconds, 8);
  }
  header[12] = record.type;
  return Buffer.concat([header, record.payload]);
};

export const packetLoggerStream = (
  records: readonly PacketLoggerFixtureRecord[],
  byteOrder: "big-endian" | "little-endian" = "big-endian",
): Buffer =>
  Buffer.concat(
    records.map((record) => encodePacketLoggerRecord(record, byteOrder)),
  );

export const leAddressBytes = (address: string): Buffer => {
  const parts = address.split(":").map((part) => Number.parseInt(part, 16));
  return Buffer.from(parts.reverse());
};

export const uuid128LeBytes = (uuid: string): Buffer => {
  const hex = uuid.replace(/-/gu, "");
  return Buffer.from(hex, "hex").reverse();
};

export const hciCommandPayload = (
  opcode: number,
  params = Buffer.alloc(0),
): Buffer => {
  const header = Buffer.alloc(3);
  header.writeUInt16LE(opcode, 0);
  header[2] = params.length;
  return Buffer.concat([header, params]);
};

export const hciLeAdvertisingReport = (options: {
  readonly address: string;
  readonly addressType?: number;
  readonly name?: string;
  readonly uuid16s?: readonly number[];
  readonly uuid128s?: readonly string[];
  readonly rssi?: number;
}): Buffer => {
  const ads: Buffer[] = [];
  if (options.name !== undefined) {
    const nameBytes = Buffer.from(options.name, "utf8");
    ads.push(Buffer.concat([Buffer.of(nameBytes.length + 1, 0x09), nameBytes]));
  }
  if (options.uuid16s !== undefined && options.uuid16s.length > 0) {
    const body = Buffer.alloc(options.uuid16s.length * 2);
    for (let i = 0; i < options.uuid16s.length; i++)
      body.writeUInt16LE(options.uuid16s[i]!, i * 2);
    ads.push(Buffer.concat([Buffer.of(body.length + 1, 0x03), body]));
  }
  if (options.uuid128s !== undefined && options.uuid128s.length > 0) {
    const body = Buffer.concat(options.uuid128s.map(uuid128LeBytes));
    ads.push(Buffer.concat([Buffer.of(body.length + 1, 0x07), body]));
  }
  const adData = Buffer.concat(ads);
  const rssiByte = ((options.rssi ?? -62) + 256) & 0xff;
  const params = Buffer.concat([
    Buffer.of(0x02, 0x01, 0x00, options.addressType ?? 0x01),
    leAddressBytes(options.address),
    Buffer.of(adData.length),
    adData,
    Buffer.of(rssiByte),
  ]);
  return Buffer.concat([Buffer.of(0x3e, params.length), params]);
};

export const hciLeConnectionComplete = (options: {
  readonly connectionHandle: number;
  readonly peerAddress: string;
  readonly peerAddressType?: number;
  readonly enhanced?: boolean;
}): Buffer => {
  const handle = Buffer.alloc(2);
  handle.writeUInt16LE(options.connectionHandle, 0);
  const tail = Buffer.alloc(options.enhanced ? 18 : 6);
  const params = Buffer.concat([
    Buffer.of(options.enhanced ? 0x0a : 0x01, 0x00),
    handle,
    Buffer.of(0x00, options.peerAddressType ?? 0x01),
    leAddressBytes(options.peerAddress),
    tail,
  ]);
  return Buffer.concat([Buffer.of(0x3e, params.length), params]);
};

export const hciEncryptionChange = (
  connectionHandle: number,
  enabled: boolean,
): Buffer => {
  const body = Buffer.alloc(6);
  body[0] = 0x08;
  body[1] = 4;
  body[2] = 0x00;
  body.writeUInt16LE(connectionHandle, 3);
  body[5] = enabled ? 0x01 : 0x00;
  return body;
};

export const hciDisconnectionComplete = (
  connectionHandle: number,
  reason: number,
): Buffer => {
  const body = Buffer.alloc(6);
  body[0] = 0x05;
  body[1] = 4;
  body[2] = 0x00;
  body.writeUInt16LE(connectionHandle, 3);
  body[5] = reason;
  return body;
};

export const hciEncryptionKeyRefreshComplete = (
  connectionHandle: number,
  status = 0x00,
): Buffer => {
  const body = Buffer.alloc(5);
  body[0] = 0x30;
  body[1] = 3;
  body[2] = status;
  body.writeUInt16LE(connectionHandle, 3);
  return body;
};

export const hciEncryptionChangeV2 = (
  connectionHandle: number,
  enabled: boolean,
  keySize = 16,
  status = 0x00,
): Buffer => {
  const body = Buffer.alloc(7);
  body[0] = 0x59;
  body[1] = 5;
  body[2] = status;
  body.writeUInt16LE(connectionHandle, 3);
  body[5] = enabled ? 0x01 : 0x00;
  body[6] = keySize;
  return body;
};

export const hciLeConnectionUpdateComplete = (
  connectionHandle: number,
  status = 0x00,
): Buffer => {
  const body = Buffer.alloc(12);
  body[0] = 0x3e;
  body[1] = 10;
  body[2] = 0x03;
  body[3] = status;
  body.writeUInt16LE(connectionHandle, 4);
  body.writeUInt16LE(24, 6);
  body.writeUInt16LE(0, 8);
  body.writeUInt16LE(400, 10);
  return body;
};

export const aclContinuationPayload = (
  connectionHandle: number,
  fragment: Buffer,
): Buffer => {
  const acl = Buffer.alloc(4);
  acl.writeUInt16LE((connectionHandle & 0x0fff) | (0x01 << 12), 0);
  acl.writeUInt16LE(fragment.length, 2);
  return Buffer.concat([acl, fragment]);
};

export const splitL2capIntoAclFragments = (
  connectionHandle: number,
  cid: number,
  body: Buffer,
  maxAclBodyBytes: number,
): readonly Buffer[] => {
  const firstBodyMax = Math.max(1, maxAclBodyBytes - 4);
  const firstChunk = body.subarray(0, firstBodyMax);
  const fragments: Buffer[] = [
    aclL2capPayload(connectionHandle, cid, firstChunk, {
      declaredL2capLength: body.length,
    }),
  ];
  for (
    let offset = firstChunk.length;
    offset < body.length;
    offset += maxAclBodyBytes
  ) {
    fragments.push(
      aclContinuationPayload(
        connectionHandle,
        body.subarray(offset, offset + maxAclBodyBytes),
      ),
    );
  }
  return fragments;
};

export const aclL2capPayload = (
  connectionHandle: number,
  cid: number,
  body: Buffer,
  options: {
    readonly pbFlag?: number;
    readonly declaredL2capLength?: number;
  } = {},
): Buffer => {
  const pb = options.pbFlag ?? 0;
  const l2cap = Buffer.alloc(4);
  l2cap.writeUInt16LE(options.declaredL2capLength ?? body.length, 0);
  l2cap.writeUInt16LE(cid, 2);
  const aclBody = Buffer.concat([l2cap, body]);
  const acl = Buffer.alloc(4);
  acl.writeUInt16LE((connectionHandle & 0x0fff) | ((pb & 0x03) << 12), 0);
  acl.writeUInt16LE(aclBody.length, 2);
  return Buffer.concat([acl, aclBody]);
};

export const attExchangeMtu = (response: boolean, mtu: number): Buffer => {
  const buf = Buffer.alloc(3);
  buf[0] = response ? 0x03 : 0x02;
  buf.writeUInt16LE(mtu, 1);
  return buf;
};

export const attReadByGroupTypeRequest = (
  startHandle: number,
  endHandle: number,
  uuid16 = 0x2800,
): Buffer => {
  const buf = Buffer.alloc(7);
  buf[0] = 0x10;
  buf.writeUInt16LE(startHandle, 1);
  buf.writeUInt16LE(endHandle, 3);
  buf.writeUInt16LE(uuid16, 5);
  return buf;
};

export const attReadByGroupTypeResponse128 = (
  entries: readonly {
    readonly startHandle: number;
    readonly endHandle: number;
    readonly uuid: string;
  }[],
): Buffer => {
  const chunks: Buffer[] = [Buffer.of(0x11, 20)];
  for (const entry of entries) {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16LE(entry.startHandle, 0);
    hdr.writeUInt16LE(entry.endHandle, 2);
    chunks.push(hdr, uuid128LeBytes(entry.uuid));
  }
  return Buffer.concat(chunks);
};

export const attReadByTypeRequest = (
  startHandle: number,
  endHandle: number,
  uuid16 = 0x2803,
): Buffer => {
  const buf = Buffer.alloc(7);
  buf[0] = 0x08;
  buf.writeUInt16LE(startHandle, 1);
  buf.writeUInt16LE(endHandle, 3);
  buf.writeUInt16LE(uuid16, 5);
  return buf;
};

export const attReadByTypeResponseCharacteristics128 = (
  entries: readonly {
    readonly declarationHandle: number;
    readonly properties: number;
    readonly valueHandle: number;
    readonly uuid: string;
  }[],
): Buffer => {
  const chunks: Buffer[] = [Buffer.of(0x09, 21)];
  for (const entry of entries) {
    const hdr = Buffer.alloc(5);
    hdr.writeUInt16LE(entry.declarationHandle, 0);
    hdr[2] = entry.properties;
    hdr.writeUInt16LE(entry.valueHandle, 3);
    chunks.push(hdr, uuid128LeBytes(entry.uuid));
  }
  return Buffer.concat(chunks);
};

export const attFindInformationResponse16 = (
  entries: readonly { readonly handle: number; readonly uuid16: number }[],
): Buffer => {
  const chunks: Buffer[] = [Buffer.of(0x05, 0x01)];
  for (const entry of entries) {
    const item = Buffer.alloc(4);
    item.writeUInt16LE(entry.handle, 0);
    item.writeUInt16LE(entry.uuid16, 2);
    chunks.push(item);
  }
  return Buffer.concat(chunks);
};

export const attHandleValuePdu = (
  opcode: 0x12 | 0x1b | 0x1d | 0x52,
  attributeHandle: number,
  value: Buffer,
): Buffer => {
  const hdr = Buffer.alloc(3);
  hdr[0] = opcode;
  hdr.writeUInt16LE(attributeHandle, 1);
  return Buffer.concat([hdr, value]);
};

export const attReadRequest = (attributeHandle: number): Buffer => {
  const buf = Buffer.alloc(3);
  buf[0] = 0x0a;
  buf.writeUInt16LE(attributeHandle, 1);
  return buf;
};

export const attReadResponse = (value: Buffer): Buffer =>
  Buffer.concat([Buffer.of(0x0b), value]);

export const attErrorResponse = (
  requestOpcode: number,
  attributeHandle: number,
  errorCode: number,
): Buffer => {
  const buf = Buffer.alloc(5);
  buf[0] = 0x01;
  buf[1] = requestOpcode;
  buf.writeUInt16LE(attributeHandle, 2);
  buf[4] = errorCode;
  return buf;
};

export const bleWearablePacketLoggerFixture = (
  byteOrder: "big-endian" | "little-endian" = "big-endian",
): Buffer => {
  const baseSec = 1_792_000_000;
  const connHandle = 0x0040;
  const peerAddress = "AA:BB:CC:DD:EE:FF";
  const gattlinkSvc = "abbaff00-e56a-484c-b832-8b17cf6cbfe8";
  const gattlinkTx = "abbaff01-e56a-484c-b832-8b17cf6cbfe8";
  const gattlinkRx = "abbaff02-e56a-484c-b832-8b17cf6cbfe8";
  return packetLoggerStream(
    [
      {
        seconds: baseSec,
        microseconds: 1000,
        type: 0x01,
        payload: hciLeAdvertisingReport({
          address: peerAddress,
          name: "Wearable Band",
          uuid16s: [0xfd62],
          rssi: -58,
        }),
      },
      {
        seconds: baseSec,
        microseconds: 2000,
        type: 0x01,
        payload: hciLeConnectionComplete({
          connectionHandle: connHandle,
          peerAddress,
        }),
      },
      {
        seconds: baseSec,
        microseconds: 3000,
        type: 0x01,
        payload: hciEncryptionChange(connHandle, true),
      },
      {
        seconds: baseSec,
        microseconds: 4000,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attExchangeMtu(false, 247),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 5000,
        type: 0x03,
        payload: aclL2capPayload(connHandle, 0x0004, attExchangeMtu(true, 247)),
      },
      {
        seconds: baseSec,
        microseconds: 6000,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attReadByGroupTypeRequest(0x0001, 0xffff, 0x2800),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 7000,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attReadByGroupTypeResponse128([
            { startHandle: 0x0040, endHandle: 0x0046, uuid: gattlinkSvc },
          ]),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 8000,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attReadByTypeRequest(0x0040, 0x0046, 0x2803),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 9000,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attReadByTypeResponseCharacteristics128([
            {
              declarationHandle: 0x0041,
              properties: 0x04,
              valueHandle: 0x0042,
              uuid: gattlinkTx,
            },
            {
              declarationHandle: 0x0043,
              properties: 0x10,
              valueHandle: 0x0044,
              uuid: gattlinkRx,
            },
          ]),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 10000,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attFindInformationResponse16([{ handle: 0x0045, uuid16: 0x2902 }]),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 11000,
        type: 0x02,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attHandleValuePdu(0x52, 0x0042, Buffer.from("80", "hex")),
        ),
      },
      {
        seconds: baseSec,
        microseconds: 12000,
        type: 0x03,
        payload: aclL2capPayload(
          connHandle,
          0x0004,
          attHandleValuePdu(0x1b, 0x0044, Buffer.from("8100002020", "hex")),
        ),
      },
    ],
    byteOrder,
  );
};

export const fragmentedBleWearablePacketLoggerFixture = (
  byteOrder: "big-endian" | "little-endian" = "big-endian",
): {
  readonly bytes: Buffer;
  readonly txPayloadHex: string;
  readonly rxPayloadHex: string;
} => {
  const baseSec = 1_792_001_000;
  const connHandle = 0x0042;
  const peerAddress = "11:22:33:44:55:66";
  const gattlinkTx = "abbaff01-e56a-484c-b832-8b17cf6cbfe8";
  const gattlinkRx = "abbaff02-e56a-484c-b832-8b17cf6cbfe8";

  const charDiscoveryResp = attReadByTypeResponseCharacteristics128([
    {
      declarationHandle: 0x0041,
      properties: 0x04,
      valueHandle: 0x0042,
      uuid: gattlinkTx,
    },
    {
      declarationHandle: 0x0043,
      properties: 0x10,
      valueHandle: 0x0044,
      uuid: gattlinkRx,
    },
  ]);
  const charFrags = splitL2capIntoAclFragments(
    connHandle,
    0x0004,
    charDiscoveryResp,
    20,
  );

  const txPayload = Buffer.from(
    "450000240001000040110000a9fe0002a9fe0003163416340010deadbeefcafebabe",
    "hex",
  );
  const rxPayload = Buffer.from(
    "4500002c0002000040110000a9fe0003a9fe000216341634001816fefd0000000000000001aabbccddeeff",
    "hex",
  );
  const txFrags = splitL2capIntoAclFragments(
    connHandle,
    0x0004,
    attHandleValuePdu(0x52, 0x0042, txPayload),
    18,
  );
  const rxFrags = splitL2capIntoAclFragments(
    connHandle,
    0x0004,
    attHandleValuePdu(0x1b, 0x0044, rxPayload),
    20,
  );

  const entries: {
    seconds: number;
    microseconds: number;
    type: number;
    payload: Buffer;
  }[] = [
    {
      seconds: baseSec,
      microseconds: 1000,
      type: 0x01,
      payload: hciLeConnectionComplete({
        connectionHandle: connHandle,
        peerAddress,
      }),
    },
    {
      seconds: baseSec,
      microseconds: 2000,
      type: 0x01,
      payload: hciEncryptionChangeV2(connHandle, true),
    },
    {
      seconds: baseSec,
      microseconds: 3000,
      type: 0x01,
      payload: hciLeConnectionUpdateComplete(connHandle),
    },
    {
      seconds: baseSec,
      microseconds: 4000,
      type: 0x02,
      payload: aclL2capPayload(
        connHandle,
        0x0004,
        attReadByTypeRequest(0x0040, 0x0046, 0x2803),
      ),
    },
  ];
  let us = 5000;
  for (const frag of charFrags) {
    entries.push({
      seconds: baseSec,
      microseconds: us,
      type: 0x03,
      payload: frag,
    });
    us += 1000;
  }
  const maxPairs = Math.max(txFrags.length, rxFrags.length);
  for (let index = 0; index < maxPairs; index++) {
    if (txFrags[index] !== undefined) {
      entries.push({
        seconds: baseSec,
        microseconds: us,
        type: 0x02,
        payload: txFrags[index]!,
      });
      us += 500;
    }
    if (rxFrags[index] !== undefined) {
      entries.push({
        seconds: baseSec,
        microseconds: us,
        type: 0x03,
        payload: rxFrags[index]!,
      });
      us += 500;
    }
  }
  entries.push({
    seconds: baseSec,
    microseconds: us + 1000,
    type: 0x01,
    payload: hciEncryptionKeyRefreshComplete(connHandle),
  });

  return {
    bytes: packetLoggerStream(entries, byteOrder),
    txPayloadHex: txPayload.toString("hex"),
    rxPayloadHex: rxPayload.toString("hex"),
  };
};

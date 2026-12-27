import { expect, it } from "vitest";

import {
  ASN1_MAX_TAG_NUMBER_OCTETS,
  Asn1BerFailure,
  Asn1BerReader,
  readAsn1BerHeader,
} from "./asn1Ber.js";

const read = (bytes: number[]) =>
  new Asn1BerReader(Buffer.from(bytes), 64).read();

it("keeps the identifier octet and number for a low tag", () => {
  const node = read([0x30, 0x03, 0x02, 0x01, 0x05]);
  expect(node).toMatchObject({
    tag: 0x30,
    tagClass: "universal",
    tagNumber: 16,
    constructed: true,
    contentStart: 2,
    end: 5,
  });
  expect(node.children[0]).toMatchObject({ tag: 0x02, tagNumber: 2 });
});

it("decodes a private high-tag-number four-character code", () => {
  const node = read([0xff, 0x84, 0xea, 0x85, 0x9c, 0x42, 0x02, 0x30, 0x00]);
  expect(node).toMatchObject({
    tag: 0xff,
    tagClass: "private",
    tagNumber: 0x4d414e42,
    constructed: true,
    contentStart: 7,
    end: 9,
  });
  expect(node.children[0]).toMatchObject({ tag: 0x30, start: 7 });
});

it("reports identifier and header lengths without reading content", () => {
  expect(
    readAsn1BerHeader(Uint8Array.from([0xbf, 0x81, 0x00, 0x82, 0x01, 0x00])),
  ).toEqual({
    tag: 0xbf,
    tagClass: "context",
    tagNumber: 128,
    constructed: true,
    identifierLength: 3,
    headerLength: 6,
    length: 256,
  });
  expect(readAsn1BerHeader(Uint8Array.from([0x30, 0x80]))).toMatchObject({
    headerLength: 2,
    length: null,
  });
});

it("keeps non-minimal lengths readable in BER and separates high tag octets", () => {
  expect(read([0xbf, 0x81, 0x00, 0x00])).toMatchObject({
    lengthForm: "definite",
    nonMinimalLength: false,
  });
  expect(read([0xbf, 0x81, 0x00, 0x81, 0x00])).toMatchObject({
    lengthForm: "definite",
    nonMinimalLength: true,
  });
  expect(read([0x30, 0x80, 0, 0])).toMatchObject({
    lengthForm: "indefinite",
    nonMinimalLength: false,
  });
});

it("rejects malformed and unbounded high tag numbers", () => {
  const malformed = [
    [0x1f, 0x01, 0x00],
    [0x1f, 0x80, 0x20, 0x00],
    [0x1f, ...Array<number>(ASN1_MAX_TAG_NUMBER_OCTETS).fill(0x81), 0x01, 0x00],
  ];
  for (const bytes of malformed) {
    expect(() => read(bytes)).toThrow(Asn1BerFailure);
    expect(() => read(bytes)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({ kind: "malformed" }),
      }),
    );
  }
});

it.each([
  { bytes: [0x30], offset: 0, field: "header", available: 1, required: 2 },
  { bytes: [0x1f], offset: 0, field: "header", available: 1, required: 3 },
  {
    bytes: [0x1f, 0x81],
    offset: 0,
    field: "header",
    available: 2,
    required: 4,
  },
  {
    bytes: [0x1f, 0x20],
    offset: 0,
    field: "header",
    available: 2,
    required: 3,
  },
  {
    bytes: [0x04, 0x82, 0x01],
    offset: 0,
    field: "header",
    available: 3,
    required: 4,
  },
  {
    bytes: [0x30, 0x03, 0x04, 0x05, 0x00],
    offset: 2,
    field: "value",
    available: 3,
    required: 7,
  },
  {
    bytes: [0x30, 0x80, 0x05, 0x00],
    offset: 0,
    field: "value",
    available: 4,
    required: 6,
  },
  {
    bytes: [0x30, 0x80, 0x05, 0x00, 0x00],
    offset: 0,
    field: "value",
    available: 5,
    required: 6,
  },
])(
  "reports the extent of an incomplete $field in $bytes",
  ({ bytes, offset, field, available, required }) => {
    expect(() => read(bytes)).toThrow(
      expect.objectContaining({
        failure: {
          kind: "truncated",
          format: "asn1-ber",
          detail: expect.any(String),
          offset,
          field,
          extent: { availableBytes: available, requiredBytes: required },
        },
      }),
    );
  },
);

it("keeps complete end markers and malformed encodings distinct", () => {
  expect(read([0x30, 0x80, 0x05, 0x00, 0x00, 0x00]).end).toBe(6);
  for (const bytes of [
    [0x04, 0x80, 0x00, 0x00],
    [0x04, 0x85, 1, 2, 3, 4, 5],
    [0x30, 0x80, 0x05, 0x00, 0x00, 0x01],
  ])
    expect(() => read(bytes)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({ kind: "malformed" }),
      }),
    );
});

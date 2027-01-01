import { expect, it } from "vitest";

import {
  indefinite,
  tlv,
} from "../../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import {
  derDictionary,
  derEntitlements,
  derValue,
} from "../../../tests/fixtures/provisioningProfile.js";
import { decodeDerPropertyList } from "./derPropertyList.js";

it("refuses indefinite-length DER dictionaries and entries", () => {
  const entry = tlv(0x30, derValue("a"), derValue(true));
  for (const bytes of [
    indefinite(0xb0, entry),
    tlv(0xb0, indefinite(0x30, derValue("a"), derValue(true))),
  ])
    expect(() => decodeDerPropertyList(bytes)).toThrow(/definite length/u);
});

it("requires minimal definite lengths at every level of a DER dictionary", () => {
  const entry = tlv(0x30, derValue("a"), derValue(true));
  for (const bytes of [
    Uint8Array.of(0xb0, 0x81, entry.length, ...entry),
    Uint8Array.of(0xb0, 0x82, 0, entry.length, ...entry),
    tlv(
      0xb0,
      Uint8Array.of(0x30, 0x81, entry.length - 2, ...entry.subarray(2)),
    ),
    tlv(0xb0, tlv(0x30, derValue("a"), Uint8Array.of(1, 0x81, 1, 0xff))),
  ])
    expect(() => decodeDerPropertyList(bytes)).toThrow(/non-minimal length/u);
  for (const length of [127, 128, 255, 256]) {
    const value = "x".repeat(length);
    expect(decodeDerPropertyList(derDictionary({ a: value }))).toEqual({
      a: value,
    });
  }
});

it.each([
  ["noncanonical true", 0x01, [0x01]],
  ["extra boolean byte", 0x01, [0xff, 0xff]],
  ["redundant positive sign", 0x02, [0x00, 0x7f]],
  ["redundant negative sign", 0x02, [0xff, 0x80]],
] as const)("points to the property with a %s", (_label, tag, content) => {
  const raw = tlv(tag, Uint8Array.from(content));
  const bytes = derDictionary({ value: { raw } });
  expect(() => decodeDerPropertyList(bytes)).toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "malformed",
        format: "der-property-list",
        offset: bytes.length - raw.length,
      }),
    }),
  );
});

it("preserves required sign octets on either side of the signed byte range", () => {
  expect(
    decodeDerPropertyList(
      derDictionary({
        positive: { raw: tlv(0x02, Uint8Array.of(0x00, 0x80)) },
        negative: { raw: tlv(0x02, Uint8Array.of(0xff, 0x7f)) },
      }),
    ),
  ).toEqual({ positive: 128, negative: -129 });
});

it("decodes the value types a DER profile uses", () => {
  expect(
    decodeDerPropertyList(
      derDictionary({
        text: "é",
        yes: true,
        no: false,
        count: 5,
        wide: { raw: tlv(0x02, Uint8Array.of(0x19, 0xaa)) },
        negative: { raw: tlv(0x02, Uint8Array.of(0xff)) },
        large: { raw: tlv(0x02, new Uint8Array(9).fill(0x7f)) },
        data: Uint8Array.of(1, 2),
        when: new Date("2044-05-01T22:13:48Z"),
        later: {
          raw: tlv(0x18, new TextEncoder().encode("20600101000000Z")),
        },
        list: ["a", ["b"]],
        nested: { raw: derEntitlements({ key: true }) },
      }),
    ),
  ).toEqual({
    text: "é",
    yes: true,
    no: false,
    count: 5,
    wide: 6570,
    negative: -1,
    large: BigInt(`0x${"7f".repeat(9)}`),
    data: Buffer.from([1, 2]),
    when: new Date("2044-05-01T22:13:48Z"),
    later: new Date("2060-01-01T00:00:00Z"),
    list: ["a", ["b"]],
    nested: { key: true },
  });
});

it.each([
  ["a non-dictionary", derValue("a"), /not a dictionary/u],
  [
    "trailing bytes",
    Buffer.concat([derDictionary({}), Buffer.from([0x05, 0])]),
    /2 byte\(s\) follow/u,
  ],
  [
    "a repeated key",
    tlv(
      0x31,
      tlv(0x30, derValue("a"), derValue(1)),
      tlv(0x30, derValue("a"), derValue(2)),
    ),
    /"a" more than once/u,
  ],
  [
    "a key without a value",
    tlv(0x31, tlv(0x30, derValue("a"))),
    /not a key and value/u,
  ],
  [
    "an unknown type",
    derDictionary({ a: { raw: tlv(0x05) } }),
    /tag 0x5 is not a supported/u,
  ],
  [
    "a later entitlements version",
    derEntitlements({}, 2),
    /version 2 is not supported/u,
  ],
  [
    "an impossible date",
    derDictionary({
      a: { raw: tlv(0x17, new TextEncoder().encode("261332000000Z")) },
    }),
    /not a valid UTC time/u,
  ],
])("refuses %s", (_name, bytes, message) => {
  expect(() => decodeDerPropertyList(bytes)).toThrow(message);
});

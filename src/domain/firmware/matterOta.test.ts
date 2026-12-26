import { describe, expect, it } from "vitest";

import {
  hasMatterOtaIdentifier,
  MATTER_OTA_PREFIX_BYTES,
  parseMatterOtaHeader,
  parseMatterOtaPrefix,
} from "./matterOta.js";
import {
  buildMatterOtaImage,
  encodeMatterOtaHeaderTlv,
} from "./otaImage.fixture.js";

const headerOf = (image: Buffer) => {
  const prefix = parseMatterOtaPrefix(image);
  if (!prefix.ok) throw prefix.error;
  return parseMatterOtaHeader(
    image.subarray(
      MATTER_OTA_PREFIX_BYTES,
      MATTER_OTA_PREFIX_BYTES + prefix.value.headerSize,
    ),
  );
};

const required = [
  { tag: 0, uint: 0xfff1, width: 2 },
  { tag: 1, uint: 0x8000, width: 2 },
  { tag: 2, uint: 1, width: 4 },
  { tag: 3, utf8: "1.0" },
  { tag: 4, uint: 0, width: 8 },
  { tag: 8, uint: 1, width: 1 },
  { tag: 9, bytes: Buffer.alloc(32) },
] as const;

describe("Matter OTA domain parser", () => {
  it("recognizes only the little-endian 0x1BEEF11E file identifier", () => {
    expect(hasMatterOtaIdentifier(buildMatterOtaImage())).toBe(true);
    expect(hasMatterOtaIdentifier(Buffer.from([0x1e, 0xf1, 0xee, 0x0b]))).toBe(
      false,
    );
  });

  it("parses the prefix and every header field", () => {
    const image = buildMatterOtaImage({
      vendorId: 0x1234,
      productId: 0x5678,
      softwareVersion: 0x0102_0304,
      softwareVersionString: "1.2.3-beta",
      minApplicable: 1,
      maxApplicable: 0x0102_0303,
      releaseNotesUrl: "https://example.invalid/notes",
    });
    expect(parseMatterOtaPrefix(image)).toMatchObject({
      ok: true,
      value: { totalSize: image.length },
    });
    expect(headerOf(image)).toMatchObject({
      ok: true,
      value: {
        vendorId: 0x1234,
        productId: 0x5678,
        softwareVersion: 0x0102_0304,
        softwareVersionString: "1.2.3-beta",
        payloadSize: "matter vendor payload".length,
        minApplicableSoftwareVersion: 1,
        maxApplicableSoftwareVersion: 0x0102_0303,
        releaseNotesUrl: "https://example.invalid/notes",
        imageDigestType: 1,
        unknownTags: [],
      },
    });
  });

  it.each([
    {
      input:
        "https://fixture-user:fixture-password@EXAMPLE.invalid/a/../notes?password=keep#part",
      expected: "https://EXAMPLE.invalid/a/../notes?password=keep#part",
      redacted: true,
    },
    {
      input: "https://EXAMPLE.invalid/a/../notes?password=keep#part",
      expected: "https://EXAMPLE.invalid/a/../notes?password=keep#part",
      redacted: false,
    },
    {
      input: "//fixture-user:fixture-password@EXAMPLE.invalid/notes",
      expected: "//EXAMPLE.invalid/notes",
      redacted: true,
    },
  ])(
    "excludes only release-note URL userinfo: $input",
    ({ input, expected, redacted }) => {
      expect(
        headerOf(buildMatterOtaImage({ releaseNotesUrl: input })),
      ).toMatchObject({
        ok: true,
        value: {
          releaseNotesUrl: expected,
          releaseNotesUrlCredentialsRedacted: redacted,
        },
      });
    },
  );

  it.each([
    { label: "unknown top-level", raw: Buffer.from([0x2c, 12, 2, 0xc3, 0x28]) },
    {
      label: "unknown nested",
      raw: Buffer.from([0x35, 12, 0x2c, 0, 2, 0xc3, 0x28, 0x18]),
    },
  ])("validates UTF-8 in $label fields", ({ raw }) => {
    const header = encodeMatterOtaHeaderTlv([...required, { tag: 12, raw }]);
    const offset =
      MATTER_OTA_PREFIX_BYTES + header.indexOf(Buffer.from([0xc3, 0x28]));
    expect(parseMatterOtaHeader(header)).toMatchObject({
      ok: false,
      error: { failure: { kind: "malformed", field: "header_tlv", offset } },
    });
    const valid = Buffer.from(raw);
    valid[valid.indexOf(0x28)] = 0xa9;
    expect(
      parseMatterOtaHeader(
        encodeMatterOtaHeaderTlv([...required, { tag: 12, raw: valid }]),
      ),
    ).toMatchObject({
      ok: true,
      value: { unknownTags: [12] },
    });
  });

  it("accepts any integer width, skips unknown nested containers and reports unknown tags", () => {
    const header = encodeMatterOtaHeaderTlv([
      { tag: 0, uint: 0xfff1, width: 8 },
      ...required.slice(1),
      { tag: 12, raw: Buffer.from([0x35, 12, 0x24, 1, 7, 0x18]) },
    ]);
    expect(parseMatterOtaHeader(header)).toMatchObject({
      ok: true,
      value: { vendorId: 0xfff1, unknownTags: [12] },
    });
  });

  it.each([
    { label: "an anonymous", raw: [0x04, 7] },
    { label: "a common-profile", raw: [0x44, 1, 0, 7] },
    { label: "an implicit-profile", raw: [0x84, 1, 0, 7] },
    { label: "a fully qualified", raw: [0xc4, 0xf1, 0xff, 1, 0, 1, 0, 7] },
    { label: "a common-profile container", raw: [0x55, 1, 0, 0x04, 7, 0x18] },
  ])("counts $label header field once", ({ raw }) => {
    expect(
      parseMatterOtaHeader(
        encodeMatterOtaHeaderTlv([
          ...required,
          { tag: 0, raw: Buffer.from(raw) },
        ]),
      ),
    ).toMatchObject({
      ok: true,
      value: { vendorId: 0xfff1, unknownTags: [], nonContextFieldCount: 1 },
    });
  });

  it("refuses prefixes that are short, misidentified or larger than their file", () => {
    expect(parseMatterOtaPrefix(Buffer.alloc(8))).toMatchObject({
      ok: false,
      error: { failure: { kind: "truncated" } },
    });
    const wrongId = buildMatterOtaImage();
    wrongId.writeUInt32LE(0x0beef11e, 0);
    expect(parseMatterOtaPrefix(wrongId)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("identifier"),
        },
      },
    });
    expect(
      parseMatterOtaPrefix(buildMatterOtaImage({ totalSize: 20 })),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("header size"),
        },
      },
    });
  });

  it.each([
    {
      label: "a header that is not a structure",
      header: Buffer.from([0x16, 0x18]),
      detail: "anonymous TLV structure",
    },
    {
      label: "an unclosed structure",
      header: encodeMatterOtaHeaderTlv(required).subarray(0, -1),
      detail: "before its structure is closed",
    },
    {
      label: "a missing required field",
      header: encodeMatterOtaHeaderTlv(
        required.filter((field) => field.tag !== 2),
      ),
      detail: "SoftwareVersion",
    },
    {
      label: "a field of the wrong type",
      header: encodeMatterOtaHeaderTlv([
        { tag: 0, utf8: "x" },
        ...required.slice(1),
      ]),
      detail: "VendorID",
    },
    {
      label: "a repeated tag",
      header: encodeMatterOtaHeaderTlv([...required, { tag: 0, uint: 1 }]),
      detail: "repeats context tag 0",
    },
    {
      label: "a digest of the wrong length",
      header: encodeMatterOtaHeaderTlv([
        ...required.slice(0, 6),
        { tag: 9, bytes: Buffer.alloc(20) },
      ]),
      detail: "ImageDigest is 20 bytes",
    },
    {
      label: "bytes after the structure",
      header: Buffer.concat([
        encodeMatterOtaHeaderTlv(required),
        Buffer.from([0]),
      ]),
      detail: "follow the header TLV structure",
    },
    {
      label: "a string that runs past the header",
      header: Buffer.from([0x15, 0x2c, 3, 50, 0x41]),
      detail: "runs past the header",
    },
  ])("refuses $label", ({ header, detail }) => {
    expect(parseMatterOtaHeader(header)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", detail: expect.stringContaining(detail) },
      },
    });
  });

  it("refuses header text that is not valid UTF-8 instead of replacing it", () => {
    const invalid = Buffer.from([0x31, 0xff, 0x32]);
    for (const [tag, field] of [
      [3, "SoftwareVersionString"],
      [7, "ReleaseNotesURL"],
    ] as const) {
      const header = encodeMatterOtaHeaderTlv([
        ...required.filter((item) => item.tag !== 3),
        ...(tag === 3 ? [] : [{ tag: 3, utf8: "1.0" }]),
        { tag, raw: Buffer.from([0x2c, tag, invalid.length, ...invalid]) },
      ]);
      const offset =
        MATTER_OTA_PREFIX_BYTES + header.indexOf(Buffer.from([0x2c, tag])) + 3;
      expect(parseMatterOtaHeader(header)).toMatchObject({
        ok: false,
        error: {
          failure: {
            kind: "malformed",
            field,
            offset,
            detail: expect.stringContaining("is not valid UTF-8"),
          },
        },
      });
    }
  });

  it("reads signed integers and refuses a 64-bit string length past the header", () => {
    expect(
      parseMatterOtaHeader(
        encodeMatterOtaHeaderTlv([
          ...required,
          {
            tag: 13,
            raw: Buffer.from([
              0x23, 13, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            ]),
          },
        ]),
      ),
    ).toMatchObject({ ok: true, value: { unknownTags: [13] } });
    expect(
      parseMatterOtaHeader(
        encodeMatterOtaHeaderTlv([
          ...required,
          { tag: 14, raw: Buffer.from([0x33, 14, ...Buffer.alloc(8, 0xff)]) },
        ]),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining(
            "TLV string of 18446744073709551615 bytes runs past the header",
          ),
        },
      },
    });
  });
});

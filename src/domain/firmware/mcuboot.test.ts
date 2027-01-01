import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  MCUBOOT_LEGACY_V1_MAGIC,
  MCUBOOT_MAGIC,
  MCUBOOT_PROTECTED_TLV_MAGIC,
  MCUBOOT_TLV_MAGIC,
  parseMcubootHeader,
  parseMcubootTlvArea,
  parseMcubootTlvInfo,
  recognizeMcubootPrefix,
} from "./mcuboot.js";
import { buildMcubootImage } from "./mcuboot.fixture.js";

describe("mcuboot domain parser", () => {
  it("recognizes 0x96f3b83d and legacy 0x96f3b83c prefixes", () => {
    expect(recognizeMcubootPrefix(buildMcubootImage())).toBe("mcuboot");
    expect(
      recognizeMcubootPrefix(
        buildMcubootImage({ magic: MCUBOOT_LEGACY_V1_MAGIC }),
      ),
    ).toBe("mcuboot-v1");
    expect(
      recognizeMcubootPrefix(Buffer.from([0x3d, 0xb8, 0xf3])),
    ).toBeUndefined();
    expect(recognizeMcubootPrefix(Buffer.from("ANDROID!"))).toBeUndefined();
  });

  it("parses the 32-byte little-endian image_header and classifies known and unknown flags", () => {
    const image = buildMcubootImage({
      loadAddress: 0x0802_0000,
      headerSize: 512,
      declaredImageSize: 4096,
      flags: (0x0000_0020 | 0x0000_0400 | 0x8000_0000) >>> 0,
      version: { major: 2, minor: 5, revision: 14, buildNum: 9001 },
      pad1: 0xdead_beef,
      protectedTlvs: [{ type: 0x50, value: Buffer.from([1, 0, 0, 0]) }],
      omitUnprotectedTlv: true,
    });
    const parsed = parseMcubootHeader(image);
    expect(parsed).toEqual({
      ok: true,
      value: {
        magic: MCUBOOT_MAGIC,
        loadAddress: 0x0802_0000,
        headerSize: 512,
        protectedTlvSize: 12,
        imageSize: 4096,
        flags: 0x8000_0420,
        flagNames: ["ram-load", "compressed-lzma2"],
        unknownFlags: 0x8000_0000,
        encryptedFlag: false,
        compressedFlag: true,
        version: {
          major: 2,
          minor: 5,
          revision: 14,
          buildNum: 9001,
          text: "2.5.14+9001",
        },
        pad1: 0xdead_beef,
      },
    });
  });

  it("refuses truncated or malformed image_header fields with structured ParseFailureError locations", () => {
    expect(parseMcubootHeader(Buffer.alloc(20))).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "truncated",
          format: "mcuboot",
          offset: 0,
          field: "image_header",
          extent: {
            availableBytes: 20,
            requiredBytes: 32,
          },
        },
      },
    });

    const wrongMagic = buildMcubootImage({ magic: MCUBOOT_LEGACY_V1_MAGIC });
    expect(parseMcubootHeader(wrongMagic)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          format: "mcuboot",
          offset: 0,
          field: "ih_magic",
        },
      },
    });

    const tinyHeader = buildMcubootImage();
    tinyHeader.writeUInt16LE(16, 8);
    expect(parseMcubootHeader(tinyHeader)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          format: "mcuboot",
          offset: 8,
          field: "ih_hdr_size",
        },
      },
    });

    const tinyProtected = buildMcubootImage();
    tinyProtected.writeUInt16LE(2, 10);
    expect(parseMcubootHeader(tinyProtected)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          format: "mcuboot",
          offset: 10,
          field: "ih_protect_tlv_size",
        },
      },
    });
  });

  it("parses standard 0x10/0x11/0x12 digests, clears keyhash across intervening pubkey TLVs, and omits wrapped keys", () => {
    const dep = Buffer.alloc(12);
    dep[0] = 1;
    dep[4] = 3;
    dep[5] = 1;
    dep.writeUInt16LE(7, 6);
    dep.writeUInt32LE(99, 8);

    const secCnt = Buffer.alloc(4);
    secCnt.writeUInt32LE(42, 0);

    const keyhash1 = createHash("sha256").update("signer-pub-key-1").digest();
    const keyhash2 = createHash("sha256").update("signer-pub-key-2").digest();
    const pubkeyDer = Buffer.alloc(32, 0x77);
    const signature = Buffer.alloc(64, 0xaa);
    const brokenPairSignature = Buffer.alloc(64, 0xbb);
    const wrappedAesKey = Buffer.from(
      "00112233445566778899aabbccddeeff",
      "hex",
    );
    const sha384 = Buffer.alloc(48, 0x38);
    const sha512 = Buffer.alloc(64, 0x51);

    const image = buildMcubootImage({
      protectedTlvs: [
        { type: 0x40, value: dep },
        { type: 0x50, value: secCnt },
        { type: 0x99, value: Buffer.from([0xca, 0xfe]) },
      ],
      unprotectedTlvs: [
        { type: 0x11, value: sha384 },
        { type: 0x12, value: sha512 },
        { type: 0x01, value: keyhash1 },
        { type: 0x24, value: signature },
        { type: 0x01, value: keyhash2 },
        { type: 0x02, value: pubkeyDer },
        { type: 0x22, value: brokenPairSignature },
        { type: 0x31, value: wrappedAesKey },
      ],
    });

    const header = parseMcubootHeader(image);
    expect(header.ok).toBe(true);
    if (!header.ok) return;

    const protectedOffset = header.value.headerSize + header.value.imageSize;
    const protectedParsed = parseMcubootTlvArea(
      image.subarray(
        protectedOffset,
        protectedOffset + header.value.protectedTlvSize,
      ),
      "protected",
      protectedOffset,
    );
    expect(protectedParsed).toEqual({
      ok: true,
      value: {
        area: "protected",
        magic: MCUBOOT_PROTECTED_TLV_MAGIC,
        totalBytes: header.value.protectedTlvSize,
        records: [
          {
            area: "protected",
            index: 0,
            type: 0x40,
            type_name: "dependency",
            offset: protectedOffset + 4,
            length: 12,
          },
          {
            area: "protected",
            index: 1,
            type: 0x50,
            type_name: "sec-cnt",
            offset: protectedOffset + 20,
            length: 4,
          },
          {
            area: "protected",
            index: 2,
            type: 0x99,
            type_name: null,
            offset: protectedOffset + 28,
            length: 2,
          },
        ],
        digests: [],
        signatures: [],
        dependencies: [
          {
            image_id: 1,
            major: 3,
            minor: 1,
            revision: 7,
            build_num: 99,
            version_text: "3.1.7+99",
          },
        ],
        dependencyPaddingNonzeroBytes: 0,
        firstDependencyPaddingOffset: null,
        securityCounter: 42,
        encryptionTlvs: [],
      },
    });

    const unprotectedOffset = protectedOffset + header.value.protectedTlvSize;
    const unprotectedParsed = parseMcubootTlvArea(
      image.subarray(unprotectedOffset),
      "unprotected",
      unprotectedOffset,
    );
    expect(unprotectedParsed.ok).toBe(true);
    if (!unprotectedParsed.ok) return;

    expect(unprotectedParsed.value.magic).toBe(MCUBOOT_TLV_MAGIC);
    expect(unprotectedParsed.value.digests.map((d) => d.algorithm)).toEqual([
      "sha256",
      "sha384",
      "sha512",
    ]);
    expect(unprotectedParsed.value.signatures).toEqual([
      {
        area: "unprotected",
        type: 0x24,
        algorithm: "ed25519",
        length: 64,
        keyhash: keyhash1.toString("hex"),
      },
      {
        area: "unprotected",
        type: 0x22,
        algorithm: "ecdsa-sig",
        length: 64,
        keyhash: null,
      },
    ]);
    expect(unprotectedParsed.value.encryptionTlvs).toEqual(["enc-kw"]);
    expect(JSON.stringify(unprotectedParsed.value)).not.toContain(
      wrappedAesKey.toString("hex"),
    );
  });

  it("names ENC_X25519_SHA512 and the decompression and UUID TLV types", () => {
    const types = [0x34, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75];
    const records = types.map((type) => {
      const record = Buffer.alloc(6);
      record.writeUInt16LE(type, 0);
      record.writeUInt16LE(2, 2);
      record.writeUInt16LE(0xbeef, 4);
      return record;
    });
    const info = Buffer.alloc(4);
    info.writeUInt16LE(MCUBOOT_TLV_MAGIC, 0);
    info.writeUInt16LE(4 + records.length * 6, 2);

    const parsed = parseMcubootTlvArea(
      Buffer.concat([info, ...records]),
      "unprotected",
      0,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(
      parsed.value.records.map(({ type, type_name }) => [type, type_name]),
    ).toEqual([
      [0x34, "enc-x25519-sha512"],
      [0x70, "decomp-size"],
      [0x71, "decomp-sha"],
      [0x72, "decomp-signature"],
      [0x73, "comp-dec-size"],
      [0x74, "uuid-vid"],
      [0x75, "uuid-cid"],
    ]);
    expect(parsed.value.encryptionTlvs).toEqual(["enc-x25519-sha512"]);
    expect(parsed.value.digests).toEqual([]);
    expect(parsed.value.signatures).toEqual([]);
  });

  it.each([
    {
      name: "a cut info header",
      parse: () =>
        parseMcubootTlvInfo(Buffer.from([0x07, 0x69]), MCUBOOT_TLV_MAGIC, 64),
      failure: {
        kind: "truncated",
        offset: 64,
        field: "image_tlv_info",
        extent: { availableBytes: 66, requiredBytes: 68 },
      },
    },
    {
      name: "a total below the info header",
      parse: () =>
        parseMcubootTlvInfo(
          Buffer.from([0x07, 0x69, 0x02, 0x00]),
          MCUBOOT_TLV_MAGIC,
          64,
        ),
      failure: { kind: "malformed", offset: 66, field: "it_tlv_tot" },
    },
    {
      name: "an area past the available bytes",
      parse: () =>
        parseMcubootTlvArea(
          Buffer.from([0x07, 0x69, 12, 0, 0x10, 0x00]),
          "unprotected",
          100,
        ),
      failure: {
        kind: "truncated",
        offset: 100,
        extent: { availableBytes: 106, requiredBytes: 112 },
      },
    },
    {
      name: "an area that ends inside a record header",
      parse: () =>
        parseMcubootTlvArea(
          Buffer.from([0x07, 0x69, 6, 0, 0x10, 0x00]),
          "unprotected",
          100,
        ),
      failure: { kind: "malformed", offset: 104 },
    },
    {
      name: "a record longer than its area",
      parse: () =>
        parseMcubootTlvArea(
          Buffer.from([0x07, 0x69, 8, 0, 0x99, 0x00, 20, 0]),
          "unprotected",
          100,
        ),
      failure: { kind: "malformed", offset: 104, field: "it_len" },
    },
  ])("refuses $name", ({ parse, failure }) => {
    expect(parse()).toMatchObject({ ok: false, error: { failure } });
  });

  it.each([
    [0x10, 16],
    [0x11, 32],
    [0x12, 32],
    [0x01, 8],
    [0x40, 4],
    [0x50, 2],
  ])("refuses TLV type %i with a %i-byte value", (type, length) => {
    const image = buildMcubootImage({
      includeSha256: false,
      unprotectedTlvs: [{ type, value: Buffer.alloc(length) }],
    });
    const offset = 32 + 8;
    expect(
      parseMcubootTlvArea(image.subarray(offset), "unprotected", offset),
    ).toMatchObject({
      ok: false,
      error: { failure: { kind: "malformed", offset: offset + 4 } },
    });
  });

  it("counts nonzero padding bytes in dependency TLVs and locates the first file offset", () => {
    const dep = Buffer.alloc(12);
    dep[0] = 1;
    dep[2] = 0x11;
    dep[3] = 0x22;
    dep[4] = 2;
    const image = buildMcubootImage({
      includeSha256: false,
      unprotectedTlvs: [{ type: 0x40, value: dep }],
    });
    const baseOffset = 32 + 8;
    const parsed = parseMcubootTlvArea(
      image.subarray(baseOffset),
      "unprotected",
      baseOffset,
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        dependencyPaddingNonzeroBytes: 2,
        firstDependencyPaddingOffset: baseOffset + 4 + 4 + 2,
        dependencies: [{ image_id: 1, version_text: "2.0.0+0" }],
      },
    });
  });
});

import { describe, expect, it } from "vitest";

import { buildZigbeeOtaFile } from "./otaImage.fixture.js";
import {
  hasZigbeeOtaIdentifier,
  parseZigbeeOtaHeader,
  parseZigbeeOtaSubElements,
  ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT,
  zigbeeOtaSubElementName,
} from "./zigbeeOta.js";

const subElementsOf = (bytes: Buffer, maximumCount = 1024) => {
  const header = parseZigbeeOtaHeader(bytes);
  if (!header.ok) throw header.error;
  return parseZigbeeOtaSubElements(
    header.value,
    async (offset) => bytes.subarray(offset, offset + 6),
    maximumCount,
  );
};

describe("Zigbee OTA domain parser", () => {
  it("recognizes only the little-endian 0x0BEEF11E file identifier", () => {
    expect(hasZigbeeOtaIdentifier(buildZigbeeOtaFile())).toBe(true);
    expect(hasZigbeeOtaIdentifier(Buffer.from([0x1e, 0xf1, 0xee]))).toBe(false);
    expect(hasZigbeeOtaIdentifier(Buffer.from([0x0b, 0xee, 0xf1, 0x1e]))).toBe(
      false,
    );
  });

  it("parses the fixed header and every optional field its field control declares", () => {
    const parsed = parseZigbeeOtaHeader(
      buildZigbeeOtaFile({
        manufacturerCode: 0x1135,
        imageType: 0xffc0,
        fileVersion: 0x0000_0042,
        headerString: "Example dimmer",
        securityCredentialVersion: 0x02,
        upgradeFileDestination: "00124b0001020304",
        hardwareVersions: [1, 3],
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        headerVersion: 0x0100,
        headerLength: 69,
        fieldControl: 0x0007,
        unknownFieldControl: 0,
        manufacturerCode: 0x1135,
        imageType: 0xffc0,
        imageTypeName: "client-security-credentials",
        fileVersion: 0x42,
        stackVersion: 2,
        stackVersionName: "zigbee-pro",
        headerString: "Example dimmer",
        totalImageSize: 69 + 6 + 18,
        securityCredentialVersion: 2,
        securityCredentialVersionName: "se-2.0",
        upgradeFileDestination: "00124b0001020304",
        minimumHardwareVersion: 1,
        maximumHardwareVersion: 3,
        unparsedHeaderBytes: 0,
      },
    });
  });

  it("counts header bytes beyond the declared fields without interpreting them", () => {
    const parsed = parseZigbeeOtaHeader(
      buildZigbeeOtaFile({ extraHeaderBytes: 3, fieldControl: 0x0010 }),
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        headerLength: 59,
        unparsedHeaderBytes: 3,
        unknownFieldControl: 0x10,
      },
    });
  });

  it("refuses headers that are short, misidentified or inconsistent", () => {
    expect(
      parseZigbeeOtaHeader(buildZigbeeOtaFile().subarray(0, 40)),
    ).toMatchObject({
      ok: false,
      error: { failure: { kind: "truncated" } },
    });
    const wrongId = buildZigbeeOtaFile();
    wrongId.writeUInt32LE(0x1beef11e, 0);
    expect(parseZigbeeOtaHeader(wrongId)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("file identifier"),
        },
      },
    });
    expect(
      parseZigbeeOtaHeader(
        buildZigbeeOtaFile({ hardwareVersions: [1, 2], headerLength: 56 }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("smaller than the 60 bytes"),
        },
      },
    });
    expect(
      parseZigbeeOtaHeader(buildZigbeeOtaFile({ totalImageSize: 20 })),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("total image size 20"),
        },
      },
    });
  });

  it("walks sub-elements and names specified and manufacturer-specific tags", async () => {
    const result = await subElementsOf(
      buildZigbeeOtaFile({
        subElements: [
          { tag: 0x0000, value: Buffer.alloc(10, 1) },
          { tag: 0x0001, value: Buffer.alloc(4, 2) },
          { tag: 0xf001, value: Buffer.alloc(0) },
        ],
      }),
    );
    expect(result).toEqual({
      ok: true,
      value: [
        {
          index: 0,
          tag: 0,
          tagName: "upgrade-image",
          offset: 56,
          valueOffset: 62,
          length: 10,
        },
        {
          index: 1,
          tag: 1,
          tagName: "ecdsa-signature-suite-1",
          offset: 72,
          valueOffset: 78,
          length: 4,
        },
        {
          index: 2,
          tag: 0xf001,
          tagName: "manufacturer-specific",
          offset: 82,
          valueOffset: 88,
          length: 0,
        },
      ],
    });
    expect(zigbeeOtaSubElementName(0x0100)).toBeNull();
  });

  it("refuses sub-elements that overrun the total image size", async () => {
    await expect(
      subElementsOf(
        buildZigbeeOtaFile({
          subElements: [{ tag: 0, value: Buffer.alloc(4), length: 40 }],
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("declares 40 bytes past"),
        },
      },
    });
    const file = buildZigbeeOtaFile({
      subElements: [{ tag: 0, value: Buffer.alloc(4) }],
    });
    file.writeUInt32LE(file.length - 2, 52);
    await expect(subElementsOf(file)).resolves.toMatchObject({
      ok: false,
      error: { failure: { kind: "malformed" } },
    });
  });

  it("stops the walk at its sub-element allowance before retaining more records", async () => {
    // Zero-length sub-elements cost six file bytes each, so the file size
    // alone does not bound how many records the walk would retain.
    const file = buildZigbeeOtaFile({
      subElements: Array.from({ length: 5 }, () => ({
        tag: 0xf000,
        value: Buffer.alloc(0),
      })),
    });
    await expect(subElementsOf(file, 5)).resolves.toMatchObject({
      ok: true,
      value: { length: 5 },
    });
    await expect(subElementsOf(file, 4)).resolves.toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          field: "sub_element",
          limit: {
            name: ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT,
            maximum: 4,
          },
        },
      },
    });
  });

  it("reads sub-element headers through the shared bounds-checked reader", async () => {
    const file = buildZigbeeOtaFile();
    const header = parseZigbeeOtaHeader(file);
    if (!header.ok) throw header.error;
    await expect(
      parseZigbeeOtaSubElements(
        header.value,
        async (offset) => file.subarray(offset, offset + 3),
        1024,
      ),
    ).rejects.toMatchObject({
      failure: { kind: "truncated", format: "zigbee-ota" },
    });
  });
});

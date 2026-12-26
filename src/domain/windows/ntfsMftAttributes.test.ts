import { expect, it } from "vitest";
import {
  mftFileNameAttribute,
  residentMftAttribute,
} from "../../../tests/fixtures/ntfsMftExtension.js";
import {
  readMftAttributes,
  summarizeMftAttributes,
} from "./ntfsMftAttributes.js";

const scan = (...attributes: Buffer[]) => {
  const marker = Buffer.alloc(8);
  marker.writeUInt32LE(0xffffffff);
  const bytes = Buffer.concat([...attributes, marker]);
  return readMftAttributes(bytes, 0, bytes.length, 4096);
};
const nonresident = (): Buffer => {
  const attribute = Buffer.alloc(88);
  attribute.writeUInt32LE(0x80);
  attribute.writeUInt32LE(attribute.length, 4);
  attribute.writeUInt8(1, 8);
  attribute.writeUInt16LE(0x8000, 12);
  attribute.writeBigUInt64LE(5n, 24);
  attribute.writeUInt16LE(72, 32);
  attribute.writeBigUInt64LE(9007199254740993n, 48);
  attribute.writeBigUInt64LE(1n, 56);
  attribute.writeBigUInt64LE(12288n, 64);
  attribute.set([0x11, 2, 10, 0x01, 3, 0x11, 1, 0xfe, 0], 72);
  return attribute;
};

it.each([48, 72])(
  "retains %i-byte standard information independently of FILE_NAME values",
  (length) => {
    const value = Buffer.alloc(length);
    value.writeBigUInt64LE(133000000000000001n);
    value.writeBigUInt64LE(133000000000000002n, 8);
    value.writeUInt32LE(0x4000, 32);
    if (length === 72) {
      value.writeUInt32LE(42, 52);
      value.writeBigInt64LE(-1n, 64);
    }
    const result = scan(
      residentMftAttribute(0x10, 0, value),
      residentMftAttribute(0x80, 0, Buffer.from("data"), " stream"),
    );
    expect(result).toMatchObject({
      attributeCoverage: "complete",
      attributeIssue: null,
      attributes: [
        {
          type: 0x10,
          fileOffset: 4096,
          storage: {
            kind: "resident",
            standardInformation: {
              createdFileTime: "133000000000000001",
              modifiedFileTime: "133000000000000002",
              fileAttributes: 0x4000,
              securityId: length === 72 ? 42 : null,
              usn: length === 72 ? "-1" : null,
            },
          },
        },
        {
          type: 0x80,
          name: " stream",
          storage: { kind: "resident", valueBytes: 4 },
        },
      ],
    });
  },
);

it("rejects a FILE_NAME attribute with an undefined namespace", () => {
  const value = Buffer.alloc(66);
  value[65] = 4;
  const result = scan(residentMftAttribute(0x30, 0, value));
  expect(result).toMatchObject({
    attributeCoverage: "incomplete",
    attributeIssue: {
      kind: "malformed",
      message: "FILE_NAME namespace is outside the NTFS range",
    },
    fileNames: [],
  });
});

it("retains a prior FILE_NAME when the next name would read into attribute padding", () => {
  const value = Buffer.alloc(68);
  value[64] = 1;
  value.write("x", 66, "utf16le");
  const valid = residentMftAttribute(0x30, 0, value);
  value[64] = 2;
  const malformed = residentMftAttribute(0x30, 0, value);

  expect(scan(valid, malformed)).toMatchObject({
    attributes: [{ type: 0x30 }],
    fileNames: [{ name: "x", fileOffset: 4120 }],
    attributeCoverage: "incomplete",
    fileNameCoverage: "incomplete",
    attributeIssue: {
      kind: "malformed",
      fileOffset: 4192,
      message: "FILE_NAME string exceeds its value",
    },
  });
});

it("retains fragmented and sparse mapping pairs and lossless nonresident sizes without reading a volume", () => {
  const attribute = nonresident();
  const original = Buffer.from(attribute);
  expect(scan(attribute)).toMatchObject({
    attributeCoverage: "complete",
    attributeIssue: null,
    attributes: [
      {
        storage: {
          kind: "nonresident",
          lowestVcn: "0",
          highestVcn: "5",
          runCount: 3,
          sparseRunCount: 1,
          physicalBytes: "12288",
          dataBytes: "9007199254740993",
          mappingPairsFileOffset: 4168,
          mappingPairsHex: "11020a01031101fe00",
        },
      },
    ],
  });
  expect(attribute.equals(original)).toBe(true);
});

it.each([
  ["zero-length run", (b: Buffer) => b.writeUInt8(0, 73)],
  ["negative LCN", (b: Buffer) => b.writeUInt8(0xff, 74)],
  ["short VCN coverage", (b: Buffer) => b.writeBigUInt64LE(6n, 24)],
  ["oversized run field", (b: Buffer) => b.writeUInt8(0x19, 72)],
  ["overlapping run offset", (b: Buffer) => b.writeUInt16LE(64, 32)],
  ["missing run terminator", (b: Buffer) => b.fill(0x11, 80)],
  [
    "initialized size beyond data",
    (b: Buffer) => b.writeBigUInt64LE(0xffffffffffffffffn, 56),
  ],
])("isolates %s after a completed prefix", (_name, mutate) => {
  const malformed = nonresident();
  mutate(malformed);
  const result = scan(
    residentMftAttribute(0x80, 0, Buffer.from("ok")),
    malformed,
  );
  expect(result.attributes).toHaveLength(1);
  expect(result.attributeCoverage).toBe("incomplete");
  expect(result.attributeIssue).toMatchObject({
    kind: "malformed",
    fileOffset: 4128,
  });
});

it("preserves self-referential attribute-list entries without traversing a cycle", () => {
  const list = Buffer.alloc(32);
  list.writeUInt32LE(0x20);
  list.writeUInt16LE(32, 4);
  list.writeBigUInt64LE(0x0002_0000_0000_0004n, 16);
  const result = scan(residentMftAttribute(0x20, 0, list));
  expect(result).toMatchObject({
    attributeCoverage: "complete",
    fileNameCoverage: "incomplete",
    attributes: [
      {
        storage: {
          kind: "resident",
          listEntries: [
            {
              fileOffset: 4120,
              type: 0x20,
              reference: { recordNumber: 4, sequenceNumber: 2 },
              attributeId: 0,
            },
          ],
        },
      },
    ],
  });
});

it.each([
  ["resident value outside extent", (b: Buffer) => b.writeUInt32LE(1000, 16)],
  [
    "name overlaps header",
    (b: Buffer) => {
      b.writeUInt8(1, 9);
      b.writeUInt16LE(2, 10);
    },
  ],
  [
    "value overlaps name",
    (b: Buffer) => {
      b.writeUInt8(1, 9);
      b.writeUInt16LE(24, 10);
    },
  ],
])("refuses %s at the attribute owner", (_name, mutate) => {
  const attribute = residentMftAttribute(0x80, 0, Buffer.from("test"));
  mutate(attribute);
  const result = scan(attribute);
  expect(result).toMatchObject({
    attributes: [],
    attributeCoverage: "incomplete",
    attributeIssue: { kind: "malformed" },
  });
});

it("retains completed list entries and later bounded attributes after a corrupt list suffix", () => {
  const list = Buffer.alloc(64);
  list.writeUInt32LE(0x30);
  list.writeUInt16LE(32, 4);
  list.writeUInt16LE(9, 24);
  const result = scan(
    residentMftAttribute(0x20, 0, list),
    residentMftAttribute(0x80, 0, Buffer.from("tail")),
  );
  expect(result).toMatchObject({
    attributeCoverage: "incomplete",
    attributeIssue: { kind: "malformed", fileOffset: 4152 },
    attributes: [
      {
        storage: {
          kind: "resident",
          listEntries: [{ type: 0x30, attributeId: 9 }],
          listIssue: { fileOffset: 4152 },
        },
      },
      { type: 0x80, storage: { kind: "resident", valueBytes: 4 } },
    ],
  });
});

it.each([0x10, 0x30])(
  "refuses a nonresident form of resident-only attribute %i",
  (type) => {
    const attribute = nonresident();
    attribute.writeUInt32LE(type);
    expect(scan(attribute)).toMatchObject({
      attributes: [],
      attributeCoverage: "incomplete",
      attributeIssue: {
        message: "Standard information and FILE_NAME must be resident",
      },
    });
  },
);

it.each([48, 49, 60, 71, 72])(
  "keeps detail and accounting consistent for %i-byte standard information",
  (length) => {
    const marker = Buffer.alloc(8);
    marker.writeUInt32LE(0xffffffff);
    const bytes = Buffer.concat([
      residentMftAttribute(0x10, 0, Buffer.alloc(length)),
      residentMftAttribute(0x30, 0, Buffer.alloc(66)),
      marker,
    ]);
    const detail = readMftAttributes(bytes, 0, bytes.length, 4096);
    const summary = summarizeMftAttributes(bytes, 0, bytes.length, 4096);
    const valid = length === 48 || length === 72;
    expect(summary).toEqual({
      fileNameCount: valid ? 1 : 0,
      fileNameCoverage: valid ? "complete" : "incomplete",
      attributeCoverage: valid ? "complete" : "incomplete",
    });
    expect(detail.fileNames).toHaveLength(summary.fileNameCount);
    expect(detail.fileNameCoverage).toBe(summary.fileNameCoverage);
    expect(detail.attributeCoverage).toBe(summary.attributeCoverage);
  },
);

it.each([0x0100, 0x3ffe])(
  "reports reserved NTFS attribute flag bits 0x%x as malformed",
  (rawFlags) => {
    const attribute = residentMftAttribute(0x80, 0, Buffer.from("data"));
    attribute.writeUInt16LE(rawFlags, 12);
    expect(scan(attribute)).toMatchObject({
      attributeCoverage: "incomplete",
      attributeIssue: {
        kind: "malformed",
        message: `NTFS attribute flags 0x${rawFlags.toString(16).padStart(4, "0")} set reserved bits`,
      },
      attributes: [],
    });
  },
);

it.each([0x0002, 0xc003])(
  "reports an unsupported NTFS compression method 0x%x without using the bit-0 layout",
  (rawFlags) => {
    const attribute = nonresident();
    attribute.writeUInt16LE(rawFlags, 12);
    expect(scan(attribute)).toMatchObject({
      attributeCoverage: "incomplete",
      attributeIssue: {
        kind: "malformed",
        message: `NTFS attribute flags 0x${rawFlags.toString(16).padStart(4, "0")} use an unsupported compression method`,
      },
      attributes: [],
    });
  },
);

it("keeps a supported compressed control readable", () => {
  const attribute = residentMftAttribute(0x80, 0, Buffer.from("data"));
  attribute.writeUInt16LE(0x0001, 12);
  expect(scan(attribute)).toMatchObject({
    attributeCoverage: "complete",
    attributeIssue: null,
    attributes: [{ flags: 0x0001 }],
  });
});

it("keeps readable siblings after a rejected attribute flag through both readers", () => {
  const rejected = residentMftAttribute(0x80, 0, Buffer.from("data"));
  rejected.writeUInt16LE(0x0100, 12);
  const marker = Buffer.alloc(8);
  marker.writeUInt32LE(0xffffffff);
  const bytes = Buffer.concat([
    rejected,
    mftFileNameAttribute(1, "sibling"),
    marker,
  ]);
  const detail = readMftAttributes(bytes, 0, bytes.length, 4096);
  expect(detail).toMatchObject({
    attributeCoverage: "incomplete",
    attributeIssue: {
      kind: "malformed",
      message: "NTFS attribute flags 0x0100 set reserved bits",
    },
  });
  expect(detail.attributes.map((attribute) => attribute.type)).toEqual([0x30]);
  expect(detail.fileNames.map((file) => file.name)).toEqual(["sibling"]);
  expect(summarizeMftAttributes(bytes, 0, bytes.length, 4096)).toEqual({
    fileNameCount: 1,
    fileNameCoverage: "incomplete",
    attributeCoverage: "incomplete",
  });
});

it("still stops the walk on a bad outer attribute length", () => {
  const bad = residentMftAttribute(0x80, 0, Buffer.from("data"));
  bad.writeUInt32LE(16, 4);
  const marker = Buffer.alloc(8);
  marker.writeUInt32LE(0xffffffff);
  const bytes = Buffer.concat([bad, mftFileNameAttribute(2, "lost"), marker]);
  const detail = readMftAttributes(bytes, 0, bytes.length, 4096);
  expect(detail).toMatchObject({
    attributes: [],
    fileNames: [],
    attributeCoverage: "incomplete",
    attributeIssue: {
      kind: "malformed",
      message: "Invalid attribute length",
    },
  });
  expect(summarizeMftAttributes(bytes, 0, bytes.length, 4096)).toEqual({
    fileNameCount: 0,
    fileNameCoverage: "incomplete",
    attributeCoverage: "incomplete",
  });
});

import { describe, expect, it } from "vitest";

import { inspectIl2cppMetadataV108 } from "../../../src/il2cpp/Il2cppMetadataV108.js";

const version108Header = (stringBytes: Buffer) => {
  const header = Buffer.alloc(500);
  header.writeUInt32LE(0xfab11baf, 0);
  header.writeInt32LE(108, 4);
  let cursor = header.length;
  for (let index = 0; index < 41; index++) {
    const size = index === 2 ? stringBytes.length : 0;
    header.writeInt32LE(cursor, 8 + index * 12);
    header.writeInt32LE(size, 12 + index * 12);
    header.writeInt32LE(size, 16 + index * 12);
    cursor += size;
  }
  return Buffer.concat([header, stringBytes]);
};

const firstSample = async (stringBytes: Buffer) => {
  const result = await inspectIl2cppMetadataV108(version108Header(stringBytes));
  return result?.strings.sample[0];
};

describe("inspectIl2cppMetadataV108 string samples", () => {
  it.each([
    ["two-byte", "a".repeat(127), "é"],
    ["three-byte", "a".repeat(127), "€"],
    ["four-byte", "a".repeat(126), "\u{1f600}"],
  ])(
    "keeps a valid string readable when the sample cut splits a %s code point",
    async (_width, prefix, split) => {
      const sample = await firstSample(
        Buffer.from(`${prefix}${split}${"b".repeat(10)}\0`),
      );
      expect(sample).toEqual({
        offset: 0,
        value: prefix,
        value_base64: null,
        truncated: true,
      });
    },
  );

  it("keeps a code point that ends exactly at the sample cut", async () => {
    const prefix = `${"a".repeat(126)}é`;
    const sample = await firstSample(Buffer.from(`${prefix}b\0`));
    expect(sample).toMatchObject({ value: prefix, truncated: true });
  });

  it("reports invalid UTF-8 inside a truncated sample as bytes", async () => {
    const bytes = Buffer.concat([
      Buffer.from("a".repeat(10)),
      Buffer.from([0xff]),
      Buffer.from(`${"a".repeat(130)}\0`),
    ]);
    const sample = await firstSample(bytes);
    expect(sample).toEqual({
      offset: 0,
      value: null,
      value_base64: bytes.subarray(0, 128).toString("base64"),
      truncated: true,
    });
  });

  it("reports a malformed sequence at the sample cut as bytes", async () => {
    const bytes = Buffer.concat([
      Buffer.from("a".repeat(126)),
      Buffer.from([0xe0, 0x80, 0x80]),
      Buffer.from(`${"b".repeat(10)}\0`),
    ]);
    const sample = await firstSample(bytes);
    expect(sample).toEqual({
      offset: 0,
      value: null,
      value_base64: bytes.subarray(0, 128).toString("base64"),
      truncated: true,
    });
  });
});

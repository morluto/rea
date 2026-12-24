import { crc32, deflateRawSync } from "node:zlib";
import { expect, it } from "vitest";

import { BinaryReader } from "../binaryContainer.js";
import { gzipHeaderEnd, inflateFirstGzipMember } from "./gzipMember.js";

const BODY = Buffer.from("program image");

const headerWithEveryField = (flags = 0x1e): Buffer => {
  const fields = Buffer.concat([
    Buffer.from([0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3]),
    Buffer.from([3, 0, 1, 2, 3]),
    Buffer.from("name\0comment\0"),
  ]);
  const headerCrc = Buffer.alloc(2);
  headerCrc.writeUInt16LE(crc32(fields) & 0xffff);
  return Buffer.concat([fields, headerCrc]);
};

const memberAfter = (header: Buffer): Buffer => {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(BODY));
  trailer.writeUInt32LE(BODY.length, 4);
  return Buffer.concat([header, deflateRawSync(BODY), trailer]);
};

const headerEnd = (bytes: Buffer) =>
  gzipHeaderEnd(new BinaryReader(bytes, true, "gzip"), 0);

it("finds the end of a gzip header that uses every optional field", () => {
  const header = headerWithEveryField();
  const member = memberAfter(header);

  expect(headerEnd(member)).toBe(header.length);
  expect(inflateFirstGzipMember(member, BODY.length)).toEqual({
    ok: true,
    value: { output: BODY, end: member.length },
  });
});

it("asks for more bytes at every cut inside a gzip header", () => {
  const header = headerWithEveryField();
  const cuts = Array.from({ length: header.length - 2 }, (_, i) => i + 2);

  expect(
    cuts.filter((cut) => headerEnd(header.subarray(0, cut)) !== null),
  ).toEqual([]);
});

it.each([0x20, 0x40, 0x80])(
  "refuses a gzip header that sets reserved flag 0x%s",
  (reserved) => {
    const member = memberAfter(headerWithEveryField(0x1e | reserved));

    expect(headerEnd(member)).toBe("invalid");
    expect(inflateFirstGzipMember(member, BODY.length)).toEqual({
      ok: false,
      error: "unreadable",
    });
  },
);

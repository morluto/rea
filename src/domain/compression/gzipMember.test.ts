import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";

import { BinaryReader } from "../binaryContainer.js";
import {
  gzipHeaderEnd,
  inflateFirstGzipMember,
  inflateGzipMembers,
} from "./gzipMember.js";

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

const FIRST = gzipSync("first ");
const SECOND = gzipSync("second");
const JOINED = Buffer.from("first second");

it.each([
  { name: "nothing", rest: [] },
  { name: "a lone gzip magic byte", rest: [0x1f] },
  { name: "zeros before another member", rest: [0, 0, ...SECOND] },
  { name: "other bytes", rest: [0x1f, 0x8c, 8] },
])("joins gzip members and stops before $name", ({ rest }) => {
  const members = Buffer.concat([FIRST, SECOND]);
  expect(
    inflateGzipMembers(
      Buffer.concat([members, Buffer.from(rest)]),
      JOINED.length,
    ),
  ).toEqual({ ok: true, value: { output: JOINED, end: members.length } });
});

it("applies the output limit to all gzip members together", () => {
  const members = Buffer.concat([FIRST, SECOND]);
  const empty = gzipSync("");
  expect(inflateGzipMembers(members, JOINED.length - 1)).toEqual({
    ok: false,
    error: "too_large",
  });
  expect(inflateGzipMembers(Buffer.concat([FIRST, gzipSync("x")]), 6)).toEqual({
    ok: false,
    error: "too_large",
  });
  expect(inflateGzipMembers(Buffer.concat([FIRST, empty]), 6)).toMatchObject({
    ok: true,
    value: { end: FIRST.length + empty.length },
  });
});

it("tells a cut gzip member from a damaged one", () => {
  const cuts = Array.from({ length: SECOND.length }, (_, length) => length);
  expect(
    cuts.map((cut) => inflateGzipMembers(SECOND.subarray(0, cut), 64)),
  ).toEqual(cuts.map(() => ({ ok: false, error: "truncated" })));
  expect(
    cuts
      .slice(2)
      .map((cut) =>
        inflateGzipMembers(Buffer.concat([FIRST, SECOND.subarray(0, cut)]), 64),
      ),
  ).toEqual(cuts.slice(2).map(() => ({ ok: false, error: "truncated" })));
  const damaged = Buffer.from(SECOND);
  damaged[SECOND.length - 8]! ^= 1;
  expect(inflateGzipMembers(Buffer.concat([FIRST, damaged]), 64)).toEqual({
    ok: false,
    error: "unreadable",
  });
  expect(inflateGzipMembers(Buffer.from([0x50, 0x4b]), 64)).toEqual({
    ok: false,
    error: "unreadable",
  });
});

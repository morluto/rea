import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";

import { BinaryReader } from "../binaryContainer.js";
import {
  gzipHeaderEnd,
  gzipHeaderLayout,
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

it("keeps framing distinct from a failed header checksum", () => {
  const header = headerWithEveryField();
  const checksumOffset = header.length - 2;
  header[checksumOffset] = header[checksumOffset]! ^ 1;
  const member = memberAfter(header);
  const reader = new BinaryReader(member, true, "gzip");
  expect(gzipHeaderLayout(reader, 0)).toEqual({
    end: header.length,
    checksumOffset,
  });
  expect(headerEnd(member)).toBe("invalid");
  expect(inflateFirstGzipMember(member, BODY.length)).toEqual({
    ok: false,
    error: "unreadable",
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

it.each([
  { name: "alone", rest: Buffer.alloc(0) },
  { name: "before other bytes", rest: Buffer.from("PK") },
])("applies the output limit to all gzip members $name", ({ rest }) => {
  const inflate = (limit: number, ...members: Buffer[]) =>
    inflateGzipMembers(Buffer.concat([...members, rest]), limit);
  const tooLarge = { ok: false, error: "too_large" };
  const empty = gzipSync("");
  expect(inflate(JOINED.length - 1, FIRST, SECOND)).toEqual(tooLarge);
  expect(inflate(6, FIRST, gzipSync("x"))).toEqual(tooLarge);
  expect(inflate(0, gzipSync("x"))).toEqual(tooLarge);
  expect(inflate(6, FIRST, empty)).toMatchObject({
    ok: true,
    value: { end: FIRST.length + empty.length },
  });
});

it("applies zero and negative output limits to inflateFirstGzipMember", () => {
  const empty = gzipSync("");
  const oneByte = gzipSync("x");
  const twoBytes = gzipSync("xy");
  const emptyBadCrc = Buffer.from(empty);
  emptyBadCrc[empty.length - 8]! ^= 1;

  expect(inflateFirstGzipMember(empty, 0)).toEqual({
    ok: true,
    value: { output: Buffer.alloc(0), end: empty.length },
  });
  expect(inflateFirstGzipMember(oneByte, 0)).toEqual({
    ok: false,
    error: "too_large",
  });
  expect(inflateFirstGzipMember(twoBytes, 0)).toEqual({
    ok: false,
    error: "too_large",
  });
  expect(inflateFirstGzipMember(empty, -1)).toEqual({
    ok: false,
    error: "too_large",
  });
  expect(inflateFirstGzipMember(emptyBadCrc, 0)).toEqual({
    ok: false,
    error: "unreadable",
  });
  expect(
    inflateFirstGzipMember(empty.subarray(0, empty.length - 1), 0),
  ).toEqual({
    ok: false,
    error: "truncated",
  });
});

it("joins many short gzip members that other bytes follow", () => {
  const text = Buffer.from(
    Array.from({ length: 2000 }, (_, index) => index % 251),
  );
  const members = Buffer.concat(
    Array.from(text, (byte) => gzipSync(Buffer.of(byte))),
  );
  const inflated = inflateGzipMembers(
    Buffer.concat([members, Buffer.from("PK")]),
    text.length,
  );
  if (!inflated.ok) throw new Error(inflated.error);
  expect(inflated.value.output.equals(text)).toBe(true);
  expect(inflated.value.end).toBe(members.length);
});

it("tells a cut gzip member from a damaged one", () => {
  const cuts = Array.from({ length: SECOND.length }, (_, length) => length);
  const truncated = { ok: false, error: "truncated" };
  const unreadable = { ok: false, error: "unreadable" };
  for (const cut of cuts) {
    const part = SECOND.subarray(0, cut);
    expect(inflateGzipMembers(part, 64)).toEqual(truncated);
    if (cut >= 2)
      expect(inflateGzipMembers(Buffer.concat([FIRST, part]), 64)).toEqual(
        truncated,
      );
  }
  const wrongCrc = Buffer.from(SECOND);
  wrongCrc[SECOND.length - 8]! ^= 1;
  const wrongBlock = Buffer.from(SECOND);
  wrongBlock[10] = 0xff;
  for (const damaged of [wrongCrc, wrongBlock])
    expect(inflateGzipMembers(Buffer.concat([FIRST, damaged]), 64)).toEqual(
      unreadable,
    );
  for (const other of [Buffer.of(0x50), Buffer.of(0x50, 0x4b)])
    expect(inflateGzipMembers(other, 64)).toEqual(unreadable);
});

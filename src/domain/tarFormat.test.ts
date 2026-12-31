import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";
import { tarHeader, withGzipExtraField } from "../../tests/fixtures/tar.js";

import {
  gzipTarProbePrefixBytes,
  hasGzipTarPrefix,
  parsePaxRecords,
  parseTarNumber,
  tarHeaderChecksumMatches,
  tarHeaderDialect,
  walkPaxRecords,
} from "./tarFormat.js";

const buildHeader = (
  mutate?: (block: Buffer) => void,
  signed = false,
): Buffer => {
  const block = tarHeader({ name: "hello.txt", zeroMetadata: true }, 0);
  block.fill(0x20, 148, 156);
  mutate?.(block);
  block.write("        ", 148);
  let sum = 0;
  for (const byte of block) sum += signed && byte >= 0x80 ? byte - 0x100 : byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
};

describe("parseTarNumber", () => {
  it("parses octal and GNU base-256 values including first-byte magnitude and sign bits", () => {
    expect(parseTarNumber(Buffer.from("0000755\0"))).toBe(0o755n);
    expect(
      parseTarNumber(
        new Uint8Array([0x80, 0x00, 0x00, 0x00, 0x00, 0x2d, 0xc6, 0xc0]),
      ),
    ).toBe(3_000_000n);
    expect(
      parseTarNumber(
        new Uint8Array([0x81, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07]),
      ),
    ).toBe((1n << 56n) + 7n);
    expect(
      parseTarNumber(
        new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      ),
    ).toBe(-1n);
    expect(parseTarNumber(Buffer.from("07x5\0"))).toBeUndefined();
  });

  it.each([17, 18, 36])(
    "parses %i octal digits exactly and rejects digits after a terminator",
    (width) => {
      const digits = "7".repeat(width);
      expect(parseTarNumber(Buffer.from(`  ${digits}\0 `))).toBe(
        (1n << BigInt(width * 3)) - 1n,
      );
      expect(parseTarNumber(Buffer.from(`${digits}\0 1`))).toBeUndefined();
    },
  );
});

describe("tarHeaderChecksumMatches and tarHeaderDialect", () => {
  it("verifies unsigned and historic signed checksums and rejects corrupt or short blocks", () => {
    const ustar = buildHeader();
    expect(tarHeaderDialect(ustar)).toBe("ustar");
    expect(tarHeaderChecksumMatches(ustar)).toBe(true);

    const signed = buildHeader((block) => {
      block[0] = 0xff;
    }, true);
    expect(tarHeaderChecksumMatches(signed)).toBe(true);

    const binaryChecksum = Buffer.from(signed);
    const checksum = parseTarNumber(signed.subarray(148, 156));
    if (checksum === undefined) throw new Error("Missing fixture checksum");
    binaryChecksum.writeBigInt64BE(checksum, 148);
    binaryChecksum[148] = binaryChecksum[148]! | 0x80;
    expect(tarHeaderChecksumMatches(binaryChecksum)).toBe(true);

    const bad = Buffer.from(ustar);
    bad[0] = (bad[0] ?? 0) ^ 1;
    expect(tarHeaderChecksumMatches(bad)).toBe(false);
    expect(tarHeaderChecksumMatches(ustar.subarray(0, 100))).toBe(false);
    expect(tarHeaderDialect(ustar.subarray(0, 100))).toBeUndefined();

    const gnu = buildHeader((block) => {
      block.write("ustar  \0", 257, "latin1");
    });
    expect(tarHeaderDialect(gnu)).toBe("gnu");
  });
});

describe("walkPaxRecords and parsePaxRecords", () => {
  it.each(["00000000", "00000x18", "00000019"])(
    "rejects a malformed padded pax length %s at its record offset",
    (length) => {
      const payload = Buffer.from(`12 path=abc\n${length} path=def\n`);
      expect(walkPaxRecords(payload, () => undefined)?.offset).toBe(12);
    },
  );

  it("skips byte-counted SCHILY xattrs while preserving ordinary pax records", () => {
    const extended = Buffer.concat([
      Buffer.from("32 SCHILY.xattr.user.demo="),
      Buffer.from([0, 0xff, 0x0a, 0x3d, 0x80, 0x0a]),
      Buffer.from("12 path=abc\n"),
    ]);
    expect(parsePaxRecords(extended)).toEqual({
      records: new Map([["path", "abc"]]),
      latin1: [],
      binary: false,
    });
    const missingTerminator = Buffer.from(extended);
    missingTerminator[31] = 0x21;
    expect(parsePaxRecords(missingTerminator)).toEqual({
      reason: "pax record does not end with a newline",
    });
    const unnamed = Buffer.concat([
      Buffer.from("19 SCHILY.xattr.="),
      Buffer.from([0xff, 0x0a]),
    ]);
    expect(parsePaxRecords(unnamed)).toEqual({
      reason: "pax record value is not UTF-8",
    });
  });

  it("walks raw records with byte offsets and leaves UTF-8 policy to callers", () => {
    const valid = Buffer.from("12 path=abc\n");
    const nonUtf8 = Buffer.concat([
      Buffer.from("11 uname="),
      Buffer.from([0xff, 0x0a]),
    ]);
    const records = Buffer.concat([valid, nonUtf8, Buffer.alloc(4)]);
    const backing = new Uint8Array(records.length + 2).fill(0xff);
    backing.set(records, 1);
    const payload = backing.subarray(1, -1);
    const seen: [string, Uint8Array][] = [];
    const error = walkPaxRecords(payload, (key, value) => {
      seen.push([Buffer.from(key).toString("utf8"), value]);
    });
    expect(error).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen[0]?.[0]).toBe("path");
    expect(Buffer.from(seen[0]?.[1] ?? []).toString("utf8")).toBe("abc");
    expect(seen[1]?.[0]).toBe("uname");
    expect([...(seen[1]?.[1] ?? [])]).toEqual([0xff]);

    expect(parsePaxRecords(payload)).toEqual({
      records: new Map([
        ["path", "abc"],
        ["uname", "ÿ"],
      ]),
      latin1: ["uname"],
      binary: false,
    });
    const comment = Buffer.concat([
      Buffer.from("13 comment="),
      Buffer.from([0xff, 0x0a]),
    ]);
    expect(parsePaxRecords(comment)).toEqual({
      reason: "pax record value is not UTF-8",
    });

    const invalidLength = Buffer.from("99 path=abc\n");
    expect(parsePaxRecords(Buffer.concat([comment, invalidLength]))).toEqual({
      reason: "pax record length exceeds its extended header",
    });
    const malformed = Buffer.concat([valid, invalidLength]);
    expect(walkPaxRecords(malformed, () => undefined)).toEqual({
      offset: valid.length,
      reason: "pax record length exceeds its extended header",
    });
  });
  it("lets a later hdrcharset record override an earlier BINARY declaration", () => {
    const payload = Buffer.from(
      "21 hdrcharset=BINARY\n20 hdrcharset=UTF-8\n12 path=abc\n",
    );
    expect(parsePaxRecords(payload)).toEqual({
      records: new Map([
        ["hdrcharset", "UTF-8"],
        ["path", "abc"],
      ]),
      latin1: [],
      binary: false,
    });
    const binaryLast = Buffer.from(
      "20 hdrcharset=UTF-8\n21 hdrcharset=BINARY\n12 path=abc\n",
    );
    expect(parsePaxRecords(binaryLast)).toMatchObject({ binary: true });
  });
});

describe("hasGzipTarPrefix", () => {
  it("recognizes the first tar block across every two-member split", () => {
    const header = buildHeader();
    const missing: number[] = [];
    for (let split = 0; split <= header.length; split += 1) {
      const stream = Buffer.concat([
        gzipSync(header.subarray(0, split)),
        withGzipExtraField(gzipSync(header.subarray(split)), 16_384),
      ]);
      const initial = stream.subarray(0, 8200);
      const requested = gzipTarProbePrefixBytes(initial);
      if (!hasGzipTarPrefix(stream.subarray(0, requested))) missing.push(split);
    }
    expect(missing).toEqual([]);
  });

  it("keeps the initial read for a single member without a possible next header", () => {
    const member = gzipSync(Buffer.alloc(16_384, 0x61), { level: 0 });
    const initial = member.subarray(0, 8200);
    expect(gzipTarProbePrefixBytes(initial)).toBeLessThanOrEqual(
      initial.length,
    );
    expect(hasGzipTarPrefix(initial)).toBe(false);
  });

  it("does not treat an embedded gzip signature as a member boundary", () => {
    const payload = Buffer.alloc(16_384);
    gzipSync(buildHeader()).copy(payload, 128);
    const member = gzipSync(payload, { level: 0 });
    expect(hasGzipTarPrefix(member)).toBe(false);
  });

  it("keeps the framing and compressed input budgets across members", () => {
    const empty = gzipSync(Buffer.alloc(0));
    const final = gzipSync(buildHeader());
    const extra = withGzipExtraField(empty, 40_000);
    expect(hasGzipTarPrefix(Buffer.concat([extra, final]))).toBe(true);
    expect(hasGzipTarPrefix(Buffer.concat([extra, extra, final]))).toBe(false);
    const stored = gzipSync(Buffer.alloc(0), { level: 0 });
    expect(
      hasGzipTarPrefix(
        Buffer.concat([...Array<Buffer>(420).fill(stored), final]),
      ),
    ).toBe(false);
  });

  it("does not claim a gzip member with reserved header flags", () => {
    const member = withGzipExtraField(gzipSync(buildHeader()), 1);
    expect(hasGzipTarPrefix(member)).toBe(true);
    expect(gzipTarProbePrefixBytes(member)).toBeGreaterThan(member.length);
    for (const reserved of [0x20, 0x40, 0x80]) {
      const flagged = Buffer.from(member);
      flagged[3] = (flagged[3] ?? 0) | reserved;
      expect(hasGzipTarPrefix(flagged)).toBe(false);
      expect(gzipTarProbePrefixBytes(flagged)).toBe(0);
    }
  });
});

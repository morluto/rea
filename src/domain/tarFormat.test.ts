import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";
import { tarHeader, withGzipExtraField } from "../../tests/fixtures/tar.js";

import {
  gzipTarProbePrefixBytes,
  hasGzipTarPrefix,
  parsePaxRecords,
  parseTarNumber,
  readTarHeaderFields,
  TAR_TYPEFLAGS,
  TarExtensionState,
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

describe("readTarHeaderFields and TarExtensionState", () => {
  it("reads raw fields from ustar and gnu headers while leaving numeric policy to callers", () => {
    const badMode = buildHeader((block) => {
      block.write("07x5\0", 100);
    });
    const parsed = readTarHeaderFields(badMode);
    expect(parsed.state).toBe("header");
    if (parsed.state !== "header") return;
    expect(parsed.header.dialect).toBe("ustar");
    expect(parsed.header.mode).toBeUndefined();
    expect(parsed.header.size).toBe(0n);

    const gnuWithPrefix = buildHeader((block) => {
      block.write("ustar  \0", 257, "latin1");
      block.write("ignored-prefix\0", 345, "latin1");
    });
    const gnuParsed = readTarHeaderFields(gnuWithPrefix);
    expect(gnuParsed.state).toBe("header");
    if (gnuParsed.state !== "header") return;
    expect(gnuParsed.header.dialect).toBe("gnu");
    expect(Buffer.from(gnuParsed.header.name).toString("utf8")).toBe(
      "hello.txt",
    );
  });

  it("resolves global, local, cleared and repeated extensions consistently", () => {
    const state = new TarExtensionState();
    state.applyGlobalPax(
      new Map([
        ["size", "12"],
        ["uid", "500"],
        ["uname", "global-user"],
        ["GNU.sparse.major", "1"],
      ]),
    );
    expect(state.resolveDeclaredSize(0x30, 5n)).toEqual({
      ok: true,
      value: 12n,
      source: "pax",
    });
    expect(state.resolveDeclaredSize(TAR_TYPEFLAGS.gnuLongName, 5n)).toEqual({
      ok: true,
      value: 5n,
      source: "header",
    });
    expect(state.hasSparsePax()).toBe(true);

    state.applyLocalPax(
      new Map([
        ["size", ""],
        ["GNU.sparse.major", ""],
      ]),
      512,
    );
    expect(state.isRepeatedPerFileExtension(TAR_TYPEFLAGS.paxLocal)).toBe(true);
    expect(state.hasPendingPerFileExtension).toBe(true);
    expect(state.pendingPerFileOffset).toBe(512);
    expect(state.resolveDeclaredSize(0x30, 5n)).toEqual({
      ok: true,
      value: 5n,
      source: "header",
    });
    expect(state.hasSparsePax()).toBe(false);

    state.consumeMember();
    expect(state.hasPendingPerFileExtension).toBe(false);
    expect(state.resolveDeclaredSize(0x30, 5n)).toEqual({
      ok: true,
      value: 12n,
      source: "pax",
    });
    expect(state.hasSparsePax()).toBe(true);

    state.applyGlobalPax(new Map([["size", "bad"]]));
    expect(state.invalidPaxNumberField()).toBe("size");
    expect(state.resolveDeclaredSize(0x30, 5n)).toEqual({
      ok: false,
      error: "invalid-pax-size",
    });
  });
});

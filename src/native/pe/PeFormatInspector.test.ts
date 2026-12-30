import { describe, expect, it } from "vitest";
import { pkcs7SignedDataFixture } from "./PeCertificates.fixture.js";
import { inspectPeFormat } from "./PeFormatInspector.js";
import {
  DEFAULT_MAX_RICH_HEADER_SCAN_BYTES,
  DEFAULT_MAX_RICH_RECORDS,
  inspectPeRichHeader,
  parsePeRichHeader,
} from "./PeRichHeaderParser.js";

const align8 = (value: number): number => Math.ceil(value / 8) * 8;

const rol32 = (value: number, bits: number): number => {
  const shift = bits & 31;
  return shift === 0
    ? value >>> 0
    : ((value << shift) | (value >>> (32 - shift))) >>> 0;
};

const writeEncryptedRichHeader = (
  buf: Buffer,
  dansOffset: number,
  entries: readonly {
    readonly prodId: number;
    readonly buildNumber: number;
    readonly count: number;
  }[],
): number => {
  let checksum = dansOffset >>> 0;
  for (let i = 0; i < dansOffset; i += 1) {
    if (i >= 0x3c && i < 0x40) continue;
    checksum = (checksum + rol32(buf[i]!, i)) >>> 0;
  }
  for (const entry of entries) {
    const compId =
      (((entry.prodId & 0xffff) << 16) | (entry.buildNumber & 0xffff)) >>> 0;
    checksum = (checksum + rol32(compId, entry.count)) >>> 0;
  }
  buf.writeUInt32LE((0x536e6144 ^ checksum) >>> 0, dansOffset);
  buf.writeUInt32LE(checksum, dansOffset + 4);
  buf.writeUInt32LE(checksum, dansOffset + 8);
  buf.writeUInt32LE(checksum, dansOffset + 12);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const compId =
      (((entry.prodId & 0xffff) << 16) | (entry.buildNumber & 0xffff)) >>> 0;
    const at = dansOffset + 16 + i * 8;
    buf.writeUInt32LE((compId ^ checksum) >>> 0, at);
    buf.writeUInt32LE((entry.count ^ checksum) >>> 0, at + 4);
  }
  const richOffset = dansOffset + 16 + entries.length * 8;
  buf.writeUInt32LE(0x68636952, richOffset);
  buf.writeUInt32LE(checksum, richOffset + 4);
  return checksum;
};

const createMockPeBinary = (): Buffer => {
  const pkcs7 = pkcs7SignedDataFixture();
  const certEntryLen = align8(8 + pkcs7.length);
  const certOffset = 1024;
  const textRawOffset = align8(certOffset + certEntryLen + 64);
  const dataRawOffset = textRawOffset + 256;
  const totalSize = dataRawOffset + 256;
  const buf = Buffer.alloc(totalSize, 0);

  buf[0] = 0x4d;
  buf[1] = 0x5a;
  const peOffset = 128;
  buf.writeUInt32LE(peOffset, 0x3c);

  const xorKey = 0x12345678;
  const dansOffset = 0x50;
  const richOffset = 0x68;

  buf.writeUInt32LE(0x536e6144 ^ xorKey, dansOffset);
  buf.writeUInt32LE(0 ^ xorKey, dansOffset + 4);
  buf.writeUInt32LE(0 ^ xorKey, dansOffset + 8);
  buf.writeUInt32LE(0 ^ xorKey, dansOffset + 12);

  const dword1 = ((0x0104 << 16) | 29244) ^ xorKey;
  const count = 5 ^ xorKey;
  buf.writeUInt32LE(dword1, dansOffset + 16);
  buf.writeUInt32LE(count, dansOffset + 20);

  buf.writeUInt32LE(0x68636952, richOffset);
  buf.writeUInt32LE(xorKey, richOffset + 4);

  buf.write("PE\0\0", peOffset, "ascii");

  const coffOffset = peOffset + 4;
  buf.writeUInt16LE(0x8664, coffOffset);
  buf.writeUInt16LE(2, coffOffset + 2);
  buf.writeUInt32LE(1680000000, coffOffset + 4);
  const optHeaderSize = 240;
  buf.writeUInt16LE(optHeaderSize, coffOffset + 16);
  buf.writeUInt16LE(0x0022, coffOffset + 18);

  const optOffset = coffOffset + 20;
  buf.writeUInt16LE(0x20b, optOffset);
  buf.writeUInt32LE(0x1000, optOffset + 16);
  buf.writeBigUInt64LE(0x140000000n, optOffset + 24);
  buf.writeUInt32LE(0x1000, optOffset + 32);
  buf.writeUInt32LE(0x200, optOffset + 36);
  buf.writeUInt32LE(0x4000, optOffset + 56);
  buf.writeUInt32LE(0x200, optOffset + 60);
  buf.writeUInt16LE(3, optOffset + 68);
  buf.writeUInt16LE(0x0160, optOffset + 70);

  buf.writeUInt32LE(16, optOffset + 108);

  const rvaBase = optOffset + 112;
  buf.writeUInt32LE(certOffset, rvaBase + 4 * 8);
  buf.writeUInt32LE(certEntryLen, rvaBase + 4 * 8 + 4);

  buf.writeUInt32LE(certEntryLen, certOffset);
  buf.writeUInt16LE(0x0200, certOffset + 4);
  buf.writeUInt16LE(0x0002, certOffset + 6);
  pkcs7.copy(buf, certOffset + 8);

  const secOffset = optOffset + optHeaderSize;

  buf.write(".text\0\0\0", secOffset, "ascii");
  buf.writeUInt32LE(0x1000, secOffset + 8);
  buf.writeUInt32LE(0x1000, secOffset + 12);
  buf.writeUInt32LE(128, secOffset + 16);
  buf.writeUInt32LE(textRawOffset, secOffset + 20);
  buf.writeUInt32LE(0x60000020, secOffset + 36);

  for (let i = 0; i < 128; i += 1) buf[textRawOffset + i] = 0x90;

  const sec2Offset = secOffset + 40;
  buf.write(".data\0\0\0", sec2Offset, "ascii");
  buf.writeUInt32LE(0x1000, sec2Offset + 8);
  buf.writeUInt32LE(0x2000, sec2Offset + 12);
  buf.writeUInt32LE(64, sec2Offset + 16);
  buf.writeUInt32LE(dataRawOffset, sec2Offset + 20);
  buf.writeUInt32LE(0xc0000040, sec2Offset + 36);

  return buf;
};

describe("PeFormatInspector", () => {
  it("rejects non-MZ files", () => {
    const invalid = Buffer.from("NOT_A_PE_FILE");
    expect(inspectPeFormat(invalid)).toBeNull();
  });

  it("parses PE headers, machine architecture, and subsystems", () => {
    const peBuf = createMockPeBinary();
    const report = inspectPeFormat(peBuf);
    expect(report).not.toBeNull();
    expect(report?.machine).toBe("AMD64 (64-bit x86-64)");
    expect(report?.is64Bit).toBe(true);
    expect(report?.numberOfSections).toBe(2);
    expect(report?.subsystem).toBe("WINDOWS_CUI (Console)");
    expect(report?.entryPointRva).toBe(0x1000);
    expect(report?.imageBase).toBe(0x140000000n);
    expect(report?.limitations).toEqual([]);
  });

  it("decodes DllCharacteristics security mitigations", () => {
    const peBuf = createMockPeBinary();
    const report = inspectPeFormat(peBuf);
    expect(report?.dllCharacteristics).toContain("DYNAMIC_BASE (ASLR)");
    expect(report?.dllCharacteristics).toContain("NX_COMPAT (DEP)");
    expect(report?.dllCharacteristics).toContain("HIGH_ENTROPY_VA");
  });

  it("calculates section characteristics and Shannon entropy", () => {
    const peBuf = createMockPeBinary();
    const report = inspectPeFormat(peBuf);
    expect(report?.sections.length).toBe(2);

    const textSec = report?.sections[0];
    expect(textSec?.name).toBe(".text");
    expect(textSec?.isExecutable).toBe(true);
    expect(textSec?.isWritable).toBe(false);
    expect(textSec?.entropy).toBe(0);
    expect(textSec?.isPackedOrEncrypted).toBe(false);

    const dataSec = report?.sections[1];
    expect(dataSec?.name).toBe(".data");
    expect(dataSec?.isWritable).toBe(true);
  });

  it("extracts Authenticode digital certificate metadata through parsePeCertificatesFromBytes", () => {
    const peBuf = createMockPeBinary();
    const report = inspectPeFormat(peBuf);
    expect(report?.authenticode).toBeDefined();
    expect(report?.authenticode?.fileOffset).toBe(1024);
    expect(report?.authenticode?.size).toBeGreaterThan(8);
    expect(report?.authenticode?.revision).toBe(0x0200);
    expect(report?.authenticode?.certificateType).toBe(0x0002);
  });

  it("agrees with parsePeCertificatesFromBytes by rejecting WIN_CERTIFICATE entries with zero dwLength", () => {
    const peBuf = createMockPeBinary();
    peBuf.writeUInt32LE(0, 1024);
    const report = inspectPeFormat(peBuf);
    expect(report).not.toBeNull();
    expect(report?.authenticode).toBeUndefined();
    expect(report?.limitations[0]).toMatch(/dwLength/i);
  });

  it("parses Microsoft Rich Header and resolves VS compiler telemetry from prodId and build number", () => {
    const peBuf = createMockPeBinary();
    const rich = parsePeRichHeader(peBuf);
    expect(rich).not.toBeNull();
    expect(rich?.records.length).toBe(1);

    const record = rich?.records[0];
    expect(record?.prodId).toBe(0x0104);
    expect(record?.vsVersion).toBe("VS 2019");
    expect(record?.toolName).toBe("Utc1900_C");
    expect(record?.count).toBe(5);

    const multiGenBuf = Buffer.alloc(512, 0);
    multiGenBuf.write("MZ", 0, "ascii");
    const peOffset = 256;
    multiGenBuf.writeUInt32LE(peOffset, 0x3c);
    const records = [
      { prodId: 0x0103, buildNumber: 24215, count: 2 },
      { prodId: 0x0104, buildNumber: 24215, count: 7 },
      { prodId: 0x0104, buildNumber: 26706, count: 3 },
      { prodId: 0x0105, buildNumber: 33030, count: 4 },
      { prodId: 0x0102, buildNumber: 36260, count: 1 },
      { prodId: 0x0104, buildNumber: 24900, count: 1 },
      { prodId: 0x00fe, buildNumber: 1, count: 1 },
      { prodId: 0x0001, buildNumber: 0, count: 11 },
      { prodId: 0x006d, buildNumber: 50727, count: 2 },
      { prodId: 0x0083, buildNumber: 30729, count: 2 },
      { prodId: 0x00aa, buildNumber: 40219, count: 2 },
      { prodId: 0x00ce, buildNumber: 61030, count: 2 },
      { prodId: 0x00e0, buildNumber: 31101, count: 2 },
    ];
    writeEncryptedRichHeader(multiGenBuf, 0x50, records);
    const parsedMulti = parsePeRichHeader(multiGenBuf);
    expect(parsedMulti?.records).toEqual([
      {
        prodId: 0x0103,
        buildNumber: 24215,
        count: 2,
        toolName: "Masm1400",
        vsVersion: "VS 2015",
      },
      {
        prodId: 0x0104,
        buildNumber: 24215,
        count: 7,
        toolName: "Utc1900_C",
        vsVersion: "VS 2015",
      },
      {
        prodId: 0x0104,
        buildNumber: 26706,
        count: 3,
        toolName: "Utc1900_C",
        vsVersion: "VS 2017",
      },
      {
        prodId: 0x0105,
        buildNumber: 33030,
        count: 4,
        toolName: "Utc1900_CPP",
        vsVersion: "VS 2022",
      },
      {
        prodId: 0x0102,
        buildNumber: 36260,
        count: 1,
        toolName: "Linker1400",
        vsVersion: "VS 2026",
      },
      {
        prodId: 0x0104,
        buildNumber: 24900,
        count: 1,
        toolName: "Utc1900_C",
        vsVersion: undefined,
      },
      {
        prodId: 0x00fe,
        buildNumber: 1,
        count: 1,
        toolName: "Cvtpgd1900",
        vsVersion: undefined,
      },
      {
        prodId: 0x0001,
        buildNumber: 0,
        count: 11,
        toolName: "Import0",
        vsVersion: undefined,
      },
      {
        prodId: 0x006d,
        buildNumber: 50727,
        count: 2,
        toolName: "Utc1400_C",
        vsVersion: "VS 2005",
      },
      {
        prodId: 0x0083,
        buildNumber: 30729,
        count: 2,
        toolName: "Utc1500_C",
        vsVersion: "VS 2008",
      },
      {
        prodId: 0x00aa,
        buildNumber: 40219,
        count: 2,
        toolName: "Utc1600_C",
        vsVersion: "VS 2010",
      },
      {
        prodId: 0x00ce,
        buildNumber: 61030,
        count: 2,
        toolName: "Utc1700_C",
        vsVersion: "VS 2012",
      },
      {
        prodId: 0x00e0,
        buildNumber: 31101,
        count: 2,
        toolName: "Utc1800_C",
        vsVersion: "VS 2013",
      },
    ]);

    const misaligned = createMockPeBinary();
    const xorKey = misaligned.readUInt32LE(0x6c);
    misaligned.write("Rich", 0x64, "ascii");
    misaligned.writeUInt32LE(xorKey, 0x68);
    misaligned.writeUInt32LE(0, 0x6c);
    expect(parsePeRichHeader(misaligned)).toBeNull();

    const badPadding = createMockPeBinary();
    badPadding.writeUInt32LE(0xdeadbeef, 0x54);
    expect(parsePeRichHeader(badPadding)).toBeNull();
  });

  it("skips unrelated aligned Rich markers in the DOS stub and recovers a validated Rich header", () => {
    const peBuf = createMockPeBinary();
    peBuf.write("Rich", 0x40, "ascii");
    peBuf.writeUInt32LE(0x0badf00d, 0x44);
    const expectedChecksum = writeEncryptedRichHeader(peBuf, 0x50, [
      { prodId: 0x0104, buildNumber: 24215, count: 9 },
    ]);

    const report = inspectPeFormat(peBuf);
    expect(report).not.toBeNull();
    expect(report?.richHeader?.xorKey).toBe(expectedChecksum);
    expect(report?.richHeader?.offset).toBe(0x50);
    expect(report?.richHeader?.records).toEqual([
      {
        prodId: 0x0104,
        buildNumber: 24215,
        count: 9,
        toolName: "Utc1900_C",
        vsVersion: "VS 2015",
      },
    ]);
  });

  it("bounds Rich Header record retention and scan extent and reports omitted coverage", () => {
    const xorKey = 0x11223344;
    const totalRecords = DEFAULT_MAX_RICH_RECORDS + 200;
    const dansOffset = 0x40;
    const richOffset = dansOffset + 16 + totalRecords * 8;
    const peOffset = richOffset + 16;
    const wideRecordBuf = Buffer.alloc(peOffset + 512, 0);
    wideRecordBuf.write("MZ", 0, "ascii");
    wideRecordBuf.writeUInt32LE(peOffset, 0x3c);
    wideRecordBuf.writeUInt32LE(0x536e6144 ^ xorKey, dansOffset);
    wideRecordBuf.writeUInt32LE(xorKey, dansOffset + 4);
    wideRecordBuf.writeUInt32LE(xorKey, dansOffset + 8);
    wideRecordBuf.writeUInt32LE(xorKey, dansOffset + 12);
    for (let i = 0; i < totalRecords; i += 1) {
      const at = dansOffset + 16 + i * 8;
      wideRecordBuf.writeUInt32LE(
        (((0x0103 << 16) | 29244) ^ xorKey) >>> 0,
        at,
      );
      wideRecordBuf.writeUInt32LE(((i + 1) ^ xorKey) >>> 0, at + 4);
    }
    wideRecordBuf.writeUInt32LE(0x68636952, richOffset);
    wideRecordBuf.writeUInt32LE(xorKey, richOffset + 4);
    wideRecordBuf.write("PE\0\0", peOffset, "ascii");
    wideRecordBuf.writeUInt16LE(0x8664, peOffset + 4);
    wideRecordBuf.writeUInt16LE(0, peOffset + 6);
    wideRecordBuf.writeUInt16LE(240, peOffset + 20);
    wideRecordBuf.writeUInt16LE(0x0022, peOffset + 22);
    const optOffset = peOffset + 24;
    wideRecordBuf.writeUInt16LE(0x20b, optOffset);
    wideRecordBuf.writeUInt32LE(0x1000, optOffset + 32);
    wideRecordBuf.writeUInt32LE(0x200, optOffset + 36);
    wideRecordBuf.writeUInt32LE(0x4000, optOffset + 56);
    wideRecordBuf.writeUInt32LE(peOffset + 264, optOffset + 60);
    wideRecordBuf.writeUInt16LE(3, optOffset + 68);
    wideRecordBuf.writeUInt32LE(16, optOffset + 108);

    const cappedRich = parsePeRichHeader(wideRecordBuf);
    expect(cappedRich).not.toBeNull();
    expect(cappedRich?.declaredRecordCount).toBe(totalRecords);
    expect(cappedRich?.records).toHaveLength(DEFAULT_MAX_RICH_RECORDS);
    expect(cappedRich?.limitations[0]).toMatch(/200 omitted/);

    const cappedReport = inspectPeFormat(wideRecordBuf);
    expect(cappedReport?.richHeader?.records).toHaveLength(
      DEFAULT_MAX_RICH_RECORDS,
    );
    expect(cappedReport?.limitations.join(" ")).toMatch(/200 omitted/);

    const beyondScanPeOffset = 0x40 + DEFAULT_MAX_RICH_HEADER_SCAN_BYTES + 128;
    const beyondScanBuf = Buffer.alloc(beyondScanPeOffset + 512, 0);
    beyondScanBuf.write("MZ", 0, "ascii");
    beyondScanBuf.writeUInt32LE(beyondScanPeOffset, 0x3c);
    const lateDans = beyondScanPeOffset - 32;
    const lateRich = lateDans + 24;
    beyondScanBuf.writeUInt32LE(0x536e6144 ^ xorKey, lateDans);
    beyondScanBuf.writeUInt32LE(xorKey, lateDans + 4);
    beyondScanBuf.writeUInt32LE(xorKey, lateDans + 8);
    beyondScanBuf.writeUInt32LE(xorKey, lateDans + 12);
    beyondScanBuf.writeUInt32LE(
      (((0x0103 << 16) | 29244) ^ xorKey) >>> 0,
      lateDans + 16,
    );
    beyondScanBuf.writeUInt32LE((1 ^ xorKey) >>> 0, lateDans + 20);
    beyondScanBuf.writeUInt32LE(0x68636952, lateRich);
    beyondScanBuf.writeUInt32LE(xorKey, lateRich + 4);
    beyondScanBuf.write("PE\0\0", beyondScanPeOffset, "ascii");
    beyondScanBuf.writeUInt16LE(0x8664, beyondScanPeOffset + 4);
    beyondScanBuf.writeUInt16LE(0, beyondScanPeOffset + 6);
    beyondScanBuf.writeUInt16LE(240, beyondScanPeOffset + 20);
    beyondScanBuf.writeUInt16LE(0x0022, beyondScanPeOffset + 22);
    const lateOptOffset = beyondScanPeOffset + 24;
    beyondScanBuf.writeUInt16LE(0x20b, lateOptOffset);
    beyondScanBuf.writeUInt32LE(0x1000, lateOptOffset + 32);
    beyondScanBuf.writeUInt32LE(0x200, lateOptOffset + 36);
    beyondScanBuf.writeUInt32LE(0x4000, lateOptOffset + 56);
    beyondScanBuf.writeUInt32LE(beyondScanPeOffset + 264, lateOptOffset + 60);
    beyondScanBuf.writeUInt16LE(3, lateOptOffset + 68);
    beyondScanBuf.writeUInt32LE(16, lateOptOffset + 108);

    const boundedScan = inspectPeRichHeader(beyondScanBuf);
    expect(boundedScan.richHeader).toBeNull();
    expect(boundedScan.limitations[0]).toMatch(
      /scan stopped after 65536 bytes/,
    );

    const boundedReport = inspectPeFormat(beyondScanBuf);
    expect(boundedReport?.richHeader).toBeUndefined();
    expect(boundedReport?.limitations.join(" ")).toMatch(
      /scan stopped after 65536 bytes/,
    );

    beyondScanBuf.write("Rich", 0x40, "ascii");
    beyondScanBuf.writeUInt32LE(0x55aa55aa, 0x44);
    const boundedWithDecoy = inspectPeRichHeader(beyondScanBuf);
    expect(boundedWithDecoy.richHeader).toBeNull();
    expect(boundedWithDecoy.limitations[0]).toMatch(
      /scan stopped after 65536 bytes/,
    );
  });

  it("rejects short, invalid, or truncated optional headers and data-directory tables", () => {
    const shortBuf = Buffer.alloc(88);
    shortBuf[0] = 0x4d;
    shortBuf[1] = 0x5a;
    shortBuf.writeUInt32LE(64, 0x3c);
    shortBuf.write("PE\0\0", 64, "ascii");
    expect(inspectPeFormat(shortBuf)).toBeNull();

    const invalidMagicBuf = createMockPeBinary();
    const optOffset = 128 + 4 + 20;
    invalidMagicBuf.writeUInt16LE(0x9999, optOffset);
    expect(inspectPeFormat(invalidMagicBuf)).toBeNull();

    const truncatedSectionsBuf = createMockPeBinary().subarray(0, 432);
    expect(inspectPeFormat(truncatedSectionsBuf)).toBeNull();

    const truncDirBuf = Buffer.alloc(64 + 24 + 96);
    truncDirBuf.write("MZ", 0, "ascii");
    truncDirBuf.writeUInt32LE(64, 0x3c);
    truncDirBuf.write("PE\0\0", 64, "ascii");
    truncDirBuf.writeUInt16LE(0x014c, 68);
    truncDirBuf.writeUInt16LE(0, 70);
    truncDirBuf.writeUInt16LE(96, 84);
    truncDirBuf.writeUInt16LE(0x10b, 88);
    truncDirBuf.writeUInt32LE(16, 88 + 92);
    expect(inspectPeFormat(truncDirBuf)).toBeNull();

    const shortOptWithBytes = Buffer.alloc(512);
    truncDirBuf.copy(shortOptWithBytes);
    shortOptWithBytes.writeUInt32LE(0x200, 88 + 60);
    const anomalyReport = inspectPeFormat(shortOptWithBytes);
    expect(anomalyReport).not.toBeNull();
    expect(anomalyReport?.limitations.join(" ")).toMatch(
      /SizeOfOptionalHeader 96 ends before/,
    );
  });

  it("omits entropy and packed classification when a declared section raw range extends past EOF", () => {
    const full = createMockPeBinary();
    const fullReport = inspectPeFormat(full);
    const textOffset = fullReport!.sections[0]!.rawOffset;
    const truncatedPayloadBuf = full.subarray(0, textOffset + 32);
    const report = inspectPeFormat(truncatedPayloadBuf);
    expect(report).not.toBeNull();
    expect(report?.sections[0]?.entropy).toBeUndefined();
    expect(report?.sections[0]?.isPackedOrEncrypted).toBeUndefined();
    expect(report?.sections[1]?.entropy).toBeUndefined();
    expect(report?.sections[1]?.isPackedOrEncrypted).toBeUndefined();
  });
});

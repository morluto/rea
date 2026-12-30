import { describe, expect, it } from "vitest";
import { pkcs7SignedDataFixture } from "./PeCertificates.fixture.js";
import { inspectPeFormat } from "./PeFormatInspector.js";
import { parsePeRichHeader } from "./PeRichHeaderParser.js";

const align8 = (value: number): number => Math.ceil(value / 8) * 8;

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

  const dword1 = ((0x0103 << 16) | 29244) ^ xorKey;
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

  it("parses Microsoft Rich Header and resolves VS compiler telemetry", () => {
    const peBuf = createMockPeBinary();
    const rich = parsePeRichHeader(peBuf);
    expect(rich).not.toBeNull();
    expect(rich?.records.length).toBe(1);

    const record = rich?.records[0];
    expect(record?.prodId).toBe(0x0103);
    expect(record?.vsVersion).toBe("VS 2019");
    expect(record?.toolName).toBe("Utc1920_C");
    expect(record?.count).toBe(5);

    const misaligned = createMockPeBinary();
    const xorKey = misaligned.readUInt32LE(0x6c);
    misaligned.write("Rich", 0x64, "ascii");
    misaligned.writeUInt32LE(xorKey, 0x68);
    misaligned.writeUInt32LE(0, 0x6c);
    expect(parsePeRichHeader(misaligned)).toBeNull();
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

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  LEAF_SHA256,
  OPENSSL_BLOCK_ISSUER_SERIAL,
  OPENSSL_BLOCK_KEY_ID,
  zipEntryOffsets,
  zipWith,
} from "../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { apkSignatureResultSchema } from "../domain/apkSignature/apkSignatureReport.js";
import { ApkSignatureProvider } from "./ApkSignatureProvider.js";

const BLOCK = "META-INF/CERT.EC";

const inspected = async (bytes: Uint8Array) => {
  const path = join(await createTestTempDirectory("rea-apk-v1-"), "app.apk");
  await writeFile(path, bytes);
  const result = await closedAfterTest(new ApkSignatureProvider()).inspect({
    path,
  });
  if (!result.ok) throw result.error;
  return {
    report: apkSignatureResultSchema.parse(result.value.result),
    limitations: result.value.limitations,
  };
};

it("keeps a refused block entry unknown while reading an ignored encryption flag", async () => {
  const signed = await zipWith(
    [
      { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
      { name: BLOCK, data: OPENSSL_BLOCK_ISSUER_SERIAL },
    ],
    { dataDescriptor: false },
  );
  const { central, local } = zipEntryOffsets(signed, BLOCK);
  const flagged = Buffer.from(signed);
  flagged.writeUInt16LE(flagged.readUInt16LE(central + 8) | 1, central + 8);
  flagged.writeUInt16LE(flagged.readUInt16LE(local + 6) | 1, local + 6);
  const read = await inspected(flagged);
  expect(read.report.schemes.v1.signers).toMatchObject([
    { certificate: { sha256_fingerprint: LEAF_SHA256 }, decode_error: null },
  ]);
  expect(read.limitations).toContain(
    `${BLOCK}: the entry declares encryption (general-purpose flag bit 0); apksig ignores the flag, so its bytes were read as stored and the PKCS#7 decoding decides.`,
  );

  const encrypted = Buffer.from(flagged);
  const start =
    local +
    30 +
    encrypted.readUInt16LE(local + 26) +
    encrypted.readUInt16LE(local + 28);
  const end = start + encrypted.readUInt32LE(local + 18);
  for (let at = start; at < end; at += 1)
    encrypted.writeUInt8(encrypted.readUInt8(at) ^ 0x5a, at);
  const disagreeing = Buffer.from(signed);
  disagreeing.writeUInt32LE(end - start + 1, local + 18);
  for (const [bytes, reason] of [
    [
      encrypted,
      /^(malformed PKCS#7: |signature block deflate stream is damaged)/u,
    ],
    [
      disagreeing,
      /^local header compressed size \d+ differs from the central directory's \d+$/u,
    ],
  ] as const)
    expect((await inspected(bytes)).report.schemes.v1).toMatchObject({
      present: true,
      signers: [
        { certificate: null, decode_error: expect.stringMatching(reason) },
      ],
    });
});

it("notes bytes ignored after the PKCS#7 ContentInfo", async () => {
  const { report, limitations } = await inspected(
    await zipWith([
      { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
      {
        name: BLOCK,
        data: Uint8Array.from([...OPENSSL_BLOCK_ISSUER_SERIAL, 0, 0]),
      },
    ]),
  );
  expect(report.schemes.v1.signers).toMatchObject([
    { certificate: { sha256_fingerprint: LEAF_SHA256 }, decode_error: null },
  ]);
  expect(limitations).toContain(
    `${BLOCK}: 2 bytes follow the PKCS#7 ContentInfo and were ignored, as apksig ignores them.`,
  );
});

it("refuses a duplicated signing entry but reads the signer beside another duplicate", async () => {
  const archive = Buffer.from(
    await zipWith(
      [
        { name: "classes.dex", data: "dex" },
        { name: "classes.dey", data: "dex2" },
        { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
        { name: BLOCK, data: OPENSSL_BLOCK_ISSUER_SERIAL },
        { name: "META-INF/CERU.EC", data: OPENSSL_BLOCK_KEY_ID },
      ],
      { dataDescriptor: false },
    ),
  );
  const renamed = async (from: string, to: string) => {
    const bytes = Buffer.from(archive);
    const at = zipEntryOffsets(archive, from);
    bytes.write(to, at.central + 46, "latin1");
    bytes.write(to, at.local + 30, "latin1");
    return await inspected(bytes);
  };
  const blocks = await renamed("META-INF/CERU.EC", BLOCK);
  expect(blocks.report.schemes.v1).toMatchObject({
    present: true,
    block_files: [BLOCK, BLOCK],
    signers: [
      {
        block_file: BLOCK,
        certificate: null,
        decode_error: `duplicate entry: ${BLOCK}`,
      },
    ],
  });
  expect(blocks.limitations.join(" ")).toContain(
    `holds 1 name more than once ("${BLOCK}")`,
  );
  const dex = await renamed("classes.dey", "classes.dex");
  expect(dex.report.schemes.v1.signers).toMatchObject([
    { certificate: { sha256_fingerprint: LEAF_SHA256 }, decode_error: null },
  ]);
  expect(dex.limitations.join(" ")).toContain(
    'holds 1 name more than once ("classes.dex"); apksig rejects the v1 signature of an archive with any duplicate entry ("Duplicate entry")',
  );
});

const directoryOnly = (names: readonly Buffer[]): Buffer => {
  const cd = Buffer.concat(
    names.flatMap((name) => {
      const fixed = Buffer.alloc(46);
      fixed.writeUInt32LE(0x02014b50, 0);
      fixed.writeUInt16LE(name.length, 28);
      return [fixed, name];
    }),
  );
  const zip64 = names.length > 0xfffe;
  const tail: Buffer[] = [];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(BigInt(names.length), 24);
    record.writeBigUInt64LE(BigInt(names.length), 32);
    record.writeBigUInt64LE(BigInt(cd.length), 40);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(cd.length), 8);
    locator.writeUInt32LE(1, 16);
    tail.push(record, locator);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Math.min(names.length, 0xffff), 8);
  eocd.writeUInt16LE(Math.min(names.length, 0xffff), 10);
  eocd.writeUInt32LE(cd.length, 12);
  return Buffer.concat([cd, ...tail, eocd]);
};

it("names duplicates as apksig decodes and counts them, quoted and bounded", async () => {
  const limitationsOf = async (names: readonly Buffer[]) => {
    const { limitations } = await inspected(directoryOnly(names));
    for (const note of limitations) expect(note.length).toBeLessThan(4096);
    return limitations.filter(
      (note) => note.includes("records") || note.includes("more than once"),
    );
  };
  const latin1 = (text: string) => Buffer.from(text, "latin1");

  expect(await limitationsOf([latin1("dup\xff"), latin1("dup\xfe")])).toEqual([
    expect.stringContaining('holds 1 name more than once ("dup\uFFFD")'),
  ]);
  expect(await limitationsOf([Buffer.alloc(0), Buffer.alloc(0)])).toEqual([
    expect.stringContaining('holds 1 name more than once ("");'),
  ]);

  const long = [
    "L".repeat(0xffff),
    ...[..."ABCDEF"].map((c) => c.repeat(60_000)),
  ].flatMap((name) => [latin1(name), latin1(name)]);
  const [longNote] = await limitationsOf(long);
  expect(longNote).toContain(
    `holds 7 names more than once ("${"L".repeat(256)}"… (65535-byte name), "${"A".repeat(256)}"… (60000-byte name),`,
  );
  expect(longNote).toContain("… (60000-byte name) and 2 more); apksig rejects");

  const many = Array.from({ length: 70_000 }, (_, i) =>
    latin1(`f${String(i)}`),
  );
  const zip64Scope =
    "apksig reads only the first 65535 of the 70000 central-directory records";
  expect(await limitationsOf(many)).toEqual([
    expect.stringContaining(zip64Scope),
  ]);
  const zip64 = await limitationsOf([
    ...many,
    latin1("f0"),
    latin1("f0"),
    latin1("f1"),
    latin1("f69999"),
  ]);
  expect(zip64).toEqual([
    'apksig reads only the first 65535 of the 70004 central-directory records (it takes the count from the classic end-of-central-directory record\'s 16-bit field and ignores the Zip64 count). 3 names ("f0", "f1", "f69999") are duplicated only by records past those, which apksig does not read.',
  ]);
});

it("reads a v1 block whose local and central names differ only in malformed bytes Java decodes alike", async () => {
  const archive = Buffer.from(
    await zipWith(
      [
        { name: "META-INF/CERT�.SF", data: "Signature-Version: 1.0" },
        { name: "META-INF/CERTX.EC", data: OPENSSL_BLOCK_ISSUER_SERIAL },
      ],
      { dataDescriptor: false },
    ),
  );
  const at = zipEntryOffsets(archive, "META-INF/CERTX.EC");
  archive.write("META-INF/CERT\xff.EC", at.central + 46, "latin1");
  archive.write("META-INF/CERT\xfe.EC", at.local + 30, "latin1");
  expect((await inspected(archive)).report.schemes.v1.signers).toMatchObject([
    {
      signature_file: "META-INF/CERT�.SF",
      block_file: "META-INF/CERT�.EC",
      certificate: { sha256_fingerprint: LEAF_SHA256 },
      decode_error: null,
    },
  ]);
});

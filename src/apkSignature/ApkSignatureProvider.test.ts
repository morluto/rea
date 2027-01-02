import { u16, u32, u64 } from "../../tests/fixtures/apkSignature/integers.js";
import { createHash, X509Certificate } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  APK_SIGNATURE_V2_ID,
  APK_SIGNATURE_V3_ID,
  LEAF_CERTIFICATE,
  LEAF_SHA256,
  OID_ECDSA_SHA256,
  OID_SHA256,
  OPENSSL_BLOCK_ISSUER_SERIAL,
  ROOT_CERTIFICATE,
  ROOT_SHA256,
  oid,
  organizationalUnits,
  signedDataBlock,
  signerInfo,
  tlv,
  v2SchemeValue,
  zipEntryOffsets,
  v3SchemeValue,
  withSigningBlock,
  withSubject,
  zipWith,
} from "../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { apkSignatureResultSchema } from "../domain/apkSignature/apkSignatureReport.js";
import { ApkSignatureProvider } from "./ApkSignatureProvider.js";
import { APK_SIGNATURE_BUDGETS } from "../domain/apkSignature/apkSignatureQuery.js";
import { decodeV1SignerFromReader } from "./apkV1Signers.js";
import { apkSignatureFailure } from "./apkSignatureFailures.js";
import {
  apkSchemeSigner,
  apkSchemeValue,
} from "../../tests/fixtures/apkSignature/signingScheme.js";

const LEAF_KEY_IDENTIFIED_SIGNER = tlv(
  0x30,
  tlv(0x02, Uint8Array.of(3)),
  tlv(0x80, Buffer.from("eeee4ca425e9750d7ab95429abcc7c66a10869f8", "hex")),
  tlv(0x30, oid(OID_SHA256)),
  tlv(0x30, oid(OID_ECDSA_SHA256)),
  tlv(0x04, Uint8Array.of(1, 2, 3)),
);

const zipOf = async (names: readonly string[]): Promise<Uint8Array> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const name of names) await writer.add(name, new TextReader("x"));
  return writer.close();
};

const lp = (b: readonly number[]): number[] => [...u32(b.length), ...b];
const seq = (els: readonly (readonly number[])[]): number[] =>
  lp(els.flatMap((e) => lp(e)));

const syntheticSigned = (
  pairs: readonly { readonly id: number; readonly value: Uint8Array }[],
  options: {
    corruptLeadingSize?: boolean;
    cdEntries?: number;
    gapBeforeEocd?: number;
  } = {},
): Uint8Array => {
  const entries = Buffer.from(Array.from({ length: 64 }, (_, i) => i & 0xff));
  const framed = Buffer.concat(
    pairs.flatMap((p) => [
      Buffer.from([...u64(4 + p.value.length), ...u32(p.id)]),
      p.value,
    ]),
  );
  const size = framed.length + 8 + 16;
  const block = Buffer.concat([
    Buffer.from(u64(size)),
    framed,
    Buffer.from(u64(size)),
    Buffer.from("APK Sig Block 42", "latin1"),
  ]);
  if (options.corruptLeadingSize) block[0] = 0xff;
  const cd =
    options.cdEntries === undefined
      ? Buffer.alloc(0)
      : Buffer.from([0x50, 0x4b, 0x01, 0x02, 0, 0, 0, 0]);
  const gap = Buffer.alloc(options.gapBeforeEocd ?? 0);
  const cdOffset = entries.length + block.length;
  const records = options.cdEntries ?? 0;
  const eocd = Buffer.from([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(records),
    ...u16(records),
    ...u32(cd.length),
    ...u32(cdOffset),
    ...u16(0),
  ]);
  return Uint8Array.from(Buffer.concat([entries, block, cd, gap, eocd]));
};

const V2 = 0x7109871a;
const STAMP_V2 = 0x6dff800d;
const V31 = 0x1b93ad61;
const V3 = 0xf05368c0;
const V32 = 0x70e1c89f;
const HYBRID_MIN_SDK = 0xbf940529;
const HYBRID_MAX_SDK = 0x9f06b79c;
const ML_DSA = 0x0501;

const BOGUS_DIGEST = [
  ...u32(0x0103),
  ...lp(Array.from({ length: 32 }, () => 0xab)),
];
const BOGUS_CERT = [0x30, 0x03, 1, 2, 3];

const bogusV2Value = (): Uint8Array =>
  apkSchemeValue(
    Uint8Array.from([...seq([BOGUS_DIGEST]), ...seq([BOGUS_CERT]), ...seq([])]),
  );

const v3Value = (attributes: readonly (readonly number[])[]): Uint8Array =>
  apkSchemeValue(
    Uint8Array.from([
      ...seq([BOGUS_DIGEST]),
      ...seq([BOGUS_CERT]),
      ...u32(28),
      ...u32(0x7fffffff),
      ...seq(attributes),
    ]),
    { min: 28, max: 0x7fffffff },
  );

const hybridSigner = (
  algorithmId: number,
  range = { min: 37, max: 0x7fffffff },
  signatureAlgorithmId: number | null = algorithmId,
): Uint8Array =>
  apkSchemeSigner(
    Uint8Array.from([
      ...seq([[...u32(algorithmId), ...lp([1, 2, 3])]]),
      ...seq([[...BOGUS_CERT, algorithmId & 0xff]]),
      ...u32(range.min),
      ...u32(range.max),
      ...seq([]),
    ]),
    range,
    signatureAlgorithmId,
  );

const hybridValue = (...signers: readonly Uint8Array[]): Uint8Array =>
  Uint8Array.from(lp(signers.flatMap((signer) => [...signer])));

const lpBuf = (bytes: Uint8Array): Buffer =>
  Buffer.concat([Buffer.from(u32(bytes.length)), bytes]);

let dir: string;
const provider = new ApkSignatureProvider();
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rea-apk-sig-"));
});
afterAll(async () => {
  await provider.close();
  await rm(dir, { recursive: true, force: true });
});
const write = async (
  name: string,
  bytes: Uint8Array | string,
): Promise<string> => {
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
};
const reportOf = async (path: string) => {
  const result = await provider.inspect({ path });
  if (!result.ok) throw new Error(`expected ok: ${result.error.message}`);
  return apkSignatureResultSchema.parse(result.value.result);
};

describe("ApkSignatureProvider without the Android SDK", () => {
  it("reports an unsigned ZIP as having no scheme", async () => {
    const r = await reportOf(
      await write(
        "unsigned.apk",
        await zipOf(["classes.dex", "AndroidManifest.xml"]),
      ),
    );
    expect(Object.values(r.schemes).some((s) => s?.present)).toBe(false);
    expect(r.posture.strongest_scheme).toBe("none");
    expect(r.posture.self_consistent).toBeNull();
    expect(r.posture.v1_only).toBe(false);
  });

  it("decodes a v2 signer, keeps an unparseable certificate null, and flags a digest mismatch", async () => {
    const r = await reportOf(
      await write(
        "v2.apk",
        syntheticSigned([{ id: V2, value: bogusV2Value() }]),
      ),
    );
    expect(r.schemes.v2!.present).toBe(true);
    const signer = r.schemes.v2!.signers![0]!;
    expect(signer.certificate).toEqual({
      sha256_fingerprint: createHash("sha256")
        .update(Uint8Array.from(BOGUS_CERT))
        .digest("hex"),
      subject: null,
      issuer: null,
      serial_number: null,
      not_before: null,
      not_after: null,
      public_key_algorithm: null,
    });
    expect(signer.digests).toEqual([
      {
        signature_algorithm_id: 0x0103,
        uninterpreted_bytes: 0,
        algorithm: "sha256",
        declared_digest_hex: "ab".repeat(32),
        matches_apk: false,
      },
    ]);
    expect(r.posture.self_consistent).toBe(false);
  });
});

describe("ApkSignatureProvider declared facts", () => {
  it("reads the declared source-stamp certificate, or says why it could not", async () => {
    const stamp = Uint8Array.from(lp([...lp(BOGUS_CERT), ...seq([])]));
    const read = await reportOf(
      await write(
        "stamped.apk",
        syntheticSigned([
          { id: V2, value: bogusV2Value() },
          { id: STAMP_V2, value: stamp },
        ]),
      ),
    );
    expect(read.source_stamp).toMatchObject({
      present: true,
      certificate: {
        sha256_fingerprint: createHash("sha256")
          .update(Uint8Array.from(BOGUS_CERT))
          .digest("hex"),
      },
      decode_error: null,
    });

    const damaged = await reportOf(
      await write(
        "stamp-damaged.apk",
        syntheticSigned([
          { id: V2, value: bogusV2Value() },
          { id: STAMP_V2, value: Uint8Array.from(u32(64)) },
        ]),
      ),
    );
    expect(damaged.source_stamp).toEqual({
      present: true,
      certificate: null,
      decode_error: "source stamp data truncated",
    });
  });

  it("reads v1 signing in META-INF subdirectories only for paired blocks", async () => {
    const nested = await reportOf(
      await write(
        "v1-nested.apk",
        await zipOf(["META-INF/a/CERT.SF", "META-INF/a/CERT.RSA"]),
      ),
    );
    expect(nested.schemes.v1.present).toBe(true);
    expect(nested.schemes.v1.signers).toMatchObject([
      {
        signature_file: "META-INF/a/CERT.SF",
        block_file: "META-INF/a/CERT.RSA",
      },
    ]);
    const unpaired = await reportOf(
      await write(
        "v1-unpaired.apk",
        await zipOf(["META-INF/RSA1.SF", "META-INF/OTHER.RSA"]),
      ),
    );
    expect(unpaired.schemes.v1.present).toBe(false);
    expect(unpaired.schemes.v1.signers).toEqual([]);
    expect(unpaired.posture.v1_only).toBe(false);
  });
});

describe("ApkSignatureProvider v3.2 hybrid signing", () => {
  const inspectPairs = async (
    name: string,
    pairs: Parameters<typeof syntheticSigned>[0],
  ) => {
    const result = await provider.inspect({
      path: await write(name, syntheticSigned(pairs)),
    });
    if (!result.ok) throw new Error(result.error.message);
    return {
      report: apkSignatureResultSchema.parse(result.value.result),
      limitations: result.value.limitations,
    };
  };
  const requiring = (...extra: readonly (readonly number[])[]) => ({
    id: V3,
    value: v3Value([[...u32(HYBRID_MIN_SDK), ...u32(37)], ...extra]),
  });
  const pair = () => hybridValue(hybridSigner(0x0103), hybridSigner(ML_DSA));
  const about = (limitations: readonly string[]) =>
    limitations.filter((note) => /v3\.2 (?:block|hybrid|signers)/u.test(note));

  it("reports both hybrid signers and a met requirement", async () => {
    const { report, limitations } = await inspectPairs("hybrid.apk", [
      requiring(),
      { id: V32, value: pair() },
    ]);
    expect(report.schemes["v3.2"]).toMatchObject({
      present: true,
      signers: [
        { min_sdk: 37, signatures: [{ signature_algorithm_id: 0x0103 }] },
        {
          min_sdk: 37,
          digests: [{ signature_algorithm_id: ML_DSA, algorithm: "sha512" }],
          signatures: [{ signature_algorithm_id: ML_DSA }],
        },
      ],
    });
    expect(report.schemes.v3.signers[0]!.hybrid_requirement).toEqual({
      min_sdk: 37,
      max_sdk: null,
      decode_error: null,
    });
    expect(report.posture).toMatchObject({
      strongest_scheme: "v3.2",
      hybrid_requirement_met: true,
    });
    expect(about(limitations)).toEqual([]);
  });

  it("makes a required but missing v3.2 block visible", async () => {
    const { report, limitations } = await inspectPairs("hybrid-gone.apk", [
      requiring(),
    ]);
    expect(report.schemes["v3.2"]?.present).toBe(false);
    expect(report.posture).toMatchObject({
      strongest_scheme: "v3",
      hybrid_requirement_met: false,
    });
    expect(about(limitations)).toEqual([
      expect.stringMatching(/v3 signer 0.*from SDK 37.*has none/u),
    ]);
  });

  it("reads the requirement from a v3.1 signer too", async () => {
    const { report } = await inspectPairs("hybrid-gone31.apk", [
      { id: V3, value: v3Value([]) },
      { ...requiring(), id: V31 },
    ]);
    expect(report.schemes.v3.signers[0]!.hybrid_requirement).toBeNull();
    expect(report.posture.hybrid_requirement_met).toBe(false);
  });

  it("leaves the requirement null when no signer declares one", async () => {
    const { report, limitations } = await inspectPairs("plain-v3.apk", [
      { id: V3, value: v3Value([]) },
    ]);
    expect(report.posture.hybrid_requirement_met).toBeNull();
    expect(about(limitations)).toEqual([]);
  });

  it("compares both ends of the declared SDK range", async () => {
    const maximum = (sdk: number) => [...u32(HYBRID_MAX_SDK), ...u32(sdk)];
    const met = async (name: string, max: number) =>
      (
        await inspectPairs(name, [
          requiring(maximum(max)),
          { id: V32, value: pair() },
        ])
      ).report.posture.hybrid_requirement_met;
    expect(await met("max-same.apk", 0x7fffffff)).toBe(true);
    expect(await met("max-other.apk", 40)).toBe(false);
  });

  it("keeps an unreadable requirement unknown, and a missing block visible", async () => {
    const damaged = {
      id: V3,
      value: v3Value([[...u32(HYBRID_MIN_SDK), 37]]),
    };
    const unknown = await inspectPairs("damaged-attribute.apk", [
      damaged,
      { id: V32, value: pair() },
    ]);
    expect(unknown.report.posture.hybrid_requirement_met).toBeNull();
    expect(
      unknown.report.schemes.v3.signers[0]!.hybrid_requirement,
    ).toMatchObject({
      min_sdk: null,
      decode_error: "hybrid minimum SDK attribute truncated",
    });
    const gone = await inspectPairs("damaged-attribute-gone.apk", [damaged]);
    expect(gone.report.posture.hybrid_requirement_met).toBe(false);
  });

  it.each([
    ["one signer", [hybridSigner(ML_DSA)], /declares 1 signers/u],
    [
      "different ranges",
      [hybridSigner(0x0103, { min: 36, max: 40 }), hybridSigner(ML_DSA)],
      /different SDK ranges/u,
    ],
    [
      "two classical signers",
      [hybridSigner(0x0103), hybridSigner(0x0201)],
      /^0 of the two v3\.2 signers/u,
    ],
    [
      "a signer without signatures",
      [hybridSigner(0x0103, undefined, null), hybridSigner(ML_DSA)],
      /^v3\.2 signer 0 declares no signature with a known algorithm/u,
    ],
    [
      "a signer with an unknown signature algorithm",
      [hybridSigner(ML_DSA), hybridSigner(0x0103, undefined, 0xfedcba98)],
      /^v3\.2 signer 1 declares no signature with a known algorithm/u,
    ],
  ])("says when a v3.2 block holds %s", async (_name, signers, note) => {
    const { limitations } = await inspectPairs("odd-hybrid.apk", [
      { id: V32, value: hybridValue(...signers) },
    ]);
    expect(limitations).toContainEqual(expect.stringMatching(note));
  });

  it("names v3.2 when its block is malformed", async () => {
    const result = await provider.inspect({
      path: await write(
        "bad32.apk",
        syntheticSigned([{ id: V32, value: Uint8Array.from(u32(77)) }]),
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(JSON.stringify(result.error)).toContain("Scheme v3.2 block");
  });
});

describe("ApkSignatureProvider v1 signers", () => {
  it("compares the v1 signer with the v2 signer and reports a mismatch", async () => {
    const v1Zip = await zipWith([
      { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
      { name: "META-INF/CERT.EC", data: OPENSSL_BLOCK_ISSUER_SERIAL },
    ]);
    const same = await reportOf(
      await write(
        "v1-v2-same.apk",
        withSigningBlock(v1Zip, [
          { id: APK_SIGNATURE_V2_ID, value: v2SchemeValue(LEAF_CERTIFICATE) },
        ]),
      ),
    );
    expect(same.schemes.v1.signers[0]?.certificate?.sha256_fingerprint).toBe(
      LEAF_SHA256,
    );
    expect(same.posture.v1_signers_match_block_signers).toBe(true);
    const other = await reportOf(
      await write(
        "v1-v2-other.apk",
        withSigningBlock(v1Zip, [
          { id: APK_SIGNATURE_V2_ID, value: v2SchemeValue(ROOT_CERTIFICATE) },
        ]),
      ),
    );
    expect(other.posture.v1_signers_match_block_signers).toBe(false);
  });

  it("says why the v1 comparison is unknown when the v3 lineage cannot be decoded", async () => {
    const v1Zip = await zipWith([
      { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
      { name: "META-INF/CERT.EC", data: OPENSSL_BLOCK_ISSUER_SERIAL },
    ]);
    const lineage = [...u32(0x3ba06f8c), ...u32(1), ...u32(999)];
    const result = await provider.inspect({
      path: await write(
        "v1-v3-undecoded-lineage.apk",
        withSigningBlock(v1Zip, [
          { id: APK_SIGNATURE_V3_ID, value: v3Value([lineage]) },
        ]),
      ),
    });
    if (!result.ok) throw new Error(result.error.message);
    const report = apkSignatureResultSchema.parse(result.value.result);
    expect(report.posture.v1_signers_match_block_signers).toBeNull();
    expect(result.value.limitations).toContainEqual(
      expect.stringMatching(
        /v3.*rotation lineage.*could not be decoded.*original certificate.*unknown/iu,
      ),
    );
  });

  it("keeps a damaged or ambiguous v1 block as an explicit unknown", async () => {
    const twoSigners = signedDataBlock({
      certificates: [LEAF_CERTIFICATE, ROOT_CERTIFICATE],
      signerInfos: [
        signerInfo({ names: LEAF_CERTIFICATE }),
        signerInfo({ names: ROOT_CERTIFICATE }),
      ],
    });
    const r = await reportOf(
      await write(
        "v1-damaged.apk",
        withSigningBlock(
          await zipWith([
            { name: "META-INF/A.SF", data: "Signature-Version: 1.0" },
            { name: "META-INF/A.RSA", data: "not pkcs7" },
            { name: "META-INF/B.SF", data: "Signature-Version: 1.0" },
            { name: "META-INF/B.EC", data: twoSigners },
            { name: "META-INF/C.SF", data: "Signature-Version: 1.0" },
            {
              name: "META-INF/C.DSA",
              data: new Uint8Array(2 * 1024 * 1024),
            },
          ]),
          [{ id: APK_SIGNATURE_V2_ID, value: v2SchemeValue(LEAF_CERTIFICATE) }],
        ),
      ),
    );
    const [damaged, ambiguous, oversized] = r.schemes.v1.signers;
    expect(damaged).toMatchObject({
      block_file: "META-INF/A.RSA",
      certificate: null,
      certificates: [],
      decode_error: expect.stringContaining("malformed PKCS#7") as string,
    });
    expect(ambiguous?.certificate).toBeNull();
    expect(ambiguous?.signer_infos.map((i) => i.certificate_sha256)).toEqual([
      LEAF_SHA256,
      ROOT_SHA256,
    ]);
    expect(oversized?.decode_error).toContain("over the 1048576-byte bound");
    expect(r.posture.v1_signers_match_block_signers).toBeNull();
  });

  it.each(["issuer-and-serial", "subject-key-identifier"] as const)(
    "keeps the certificate unknown when distinct ones match one %s",
    async (identifiedBy) => {
      const alternate = withSubject(
        LEAF_CERTIFICATE,
        organizationalUnits(1, "Another certificate"),
      );
      const original = new X509Certificate(LEAF_CERTIFICATE);
      const changed = new X509Certificate(alternate);
      expect([changed.issuer, changed.serialNumber]).toEqual([
        original.issuer,
        original.serialNumber,
      ]);
      const bySerial = identifiedBy === "issuer-and-serial";
      const signer = bySerial
        ? signerInfo({ names: LEAF_CERTIFICATE })
        : LEAF_KEY_IDENTIFIED_SIGNER;
      for (const [certificates, expected] of [
        [[LEAF_CERTIFICATE, alternate], null],
        [[alternate, LEAF_CERTIFICATE], null],
        [[LEAF_CERTIFICATE, LEAF_CERTIFICATE, alternate], null],
        [[LEAF_CERTIFICATE, LEAF_CERTIFICATE], LEAF_SHA256],
        [[ROOT_CERTIFICATE, LEAF_CERTIFICATE], LEAF_SHA256],
      ] as const) {
        const zip = await zipWith([
          { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
          {
            name: "META-INF/CERT.EC",
            data: signedDataBlock({ certificates, signerInfos: [signer] }),
          },
        ]);
        const result = await provider.inspect({
          path: await write(
            "v1-identity.apk",
            withSigningBlock(zip, [
              {
                id: APK_SIGNATURE_V2_ID,
                value: v2SchemeValue(LEAF_CERTIFICATE),
              },
            ]),
          ),
        });
        if (!result.ok) throw result.error;
        const { schemes, posture } = apkSignatureResultSchema.parse(
          result.value.result,
        );
        const [found] = schemes.v1.signers;
        expect(found?.decode_error).toBeNull();
        expect(
          found?.certificates.map(
            ({ sha256_fingerprint }) => sha256_fingerprint,
          ),
        ).toEqual(
          certificates.map((bytes) =>
            createHash("sha256").update(bytes).digest("hex"),
          ),
        );
        expect({
          certificate: found?.certificate?.sha256_fingerprint ?? null,
          identified: found?.signer_infos[0]?.certificate_sha256,
          agreement: posture.v1_signers_match_block_signers,
          noted: result.value.limitations.some((note) =>
            note.includes("multiple distinct certificates match"),
          ),
        }).toEqual({
          certificate: expected,
          identified: expected,
          agreement: bySerial && expected !== null ? true : null,
          noted: expected === null,
        });
      }
    },
  );

  it("bounds inflation by the per-block limit, not by the declared size", async () => {
    const zip = Buffer.from(
      await zipWith([
        { name: "META-INF/D.SF", data: "x" },
        { name: "META-INF/D.RSA", data: new Uint8Array(2 * 1024 * 1024) },
        { name: "META-INF/E.SF", data: "x" },
        { name: "META-INF/E.RSA", data: OPENSSL_BLOCK_ISSUER_SERIAL },
      ]),
    );
    const cdOffset = zip.readUInt32LE(zip.length - 22 + 16);
    for (const name of ["META-INF/D.RSA", "META-INF/E.RSA"]) {
      const at = zip.indexOf(Buffer.from(name), cdOffset) - 46;
      zip.writeUInt32LE(100, at + 24);
    }
    const r = await reportOf(await write("v1-bomb.apk", zip));
    expect(r.schemes.v1.signers.map((signer) => signer.decode_error)).toEqual([
      "signature block inflates past the 1048576-byte bound",
      `signature block holds ${String(OPENSSL_BLOCK_ISSUER_SERIAL.length)} bytes, the central directory declares 100`,
    ]);
  });

  it("refuses more v1 signers than the budget allows, and succeeds when raised", async () => {
    const names = Array.from({ length: 33 }, (_, i) => [
      { name: `META-INF/S${String(i)}.SF`, data: "x" },
      { name: `META-INF/S${String(i)}.RSA`, data: "x" },
    ]).flat();
    const path = await write("v1-many.apk", await zipWith(names));
    const result = await provider.inspect({ path });
    if (result.ok)
      throw new Error("Accepted an archive above the v1 signer limit");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: { max_v1_signers: 32 },
        limit: {
          control_kind: "parameter",
          parameter: "max_v1_signers",
          effective_value: 32,
          required_value: 33,
          unit: "count",
          minimum: 1,
          maximum: 512,
          default_value: 32,
          applies_at: "next_call",
        },
      },
    });
    const raised = await provider.inspect({ path, max_v1_signers: 33 });
    expect(raised.ok, raised.ok ? "" : raised.error.message).toBe(true);
    const tightened = await provider.inspect({ path, max_v1_signers: 2 });
    expect(tightened.ok).toBe(false);
    if (!tightened.ok)
      expect(projectAnalysisError(tightened.error)).toMatchObject({
        details: {
          limit: {
            parameter: "max_v1_signers",
            effective_value: 2,
            required_value: 33,
          },
        },
      });
  });
});

const pairArchive = async (overrun = false): Promise<Uint8Array> => {
  const bytes = Buffer.from(
    withSigningBlock(
      await zipOf(["AndroidManifest.xml"]),
      Array.from({ length: 4097 }, () => ({
        id: 0xffffffff,
        value: new Uint8Array(),
      })),
    ),
  );
  if (overrun)
    bytes.writeBigUInt64LE(5n, bytes.readUInt32LE(bytes.length - 6) - 36);
  return bytes;
};

const v1EntryArchive = async (overrun = false): Promise<Uint8Array> => {
  const bytes = Buffer.from(
    await zipOf(
      Array.from(
        { length: 4097 },
        (_, index) => `META-INF/F${String(index)}.SF`,
      ),
    ),
  );
  if (overrun)
    bytes.writeUInt16LE(
      0xffff,
      zipEntryOffsets(bytes, "META-INF/F4096.SF").central + 28,
    );
  return bytes;
};

const crowdedV2 = (): Uint8Array => {
  const signer = v2SchemeValue(LEAF_CERTIFICATE).subarray(4);
  return Buffer.concat([
    Buffer.from(u32(signer.length * 33)),
    ...Array.from({ length: 33 }, () => signer),
  ]);
};

const schemeArchive = async (
  id: number,
  value: Uint8Array,
): Promise<Uint8Array> =>
  withSigningBlock(await zipOf(["AndroidManifest.xml"]), [{ id, value }]);

it.each([
  {
    parameter: "max_signing_block_pairs",
    maximum: 65_536,
    selected: 4096,
    archive: () => pairArchive(),
  },
  {
    parameter: "max_v1_signature_entries",
    maximum: 65_536,
    selected: 4096,
    archive: () => v1EntryArchive(),
  },
  {
    parameter: "max_signers",
    maximum: 512,
    selected: 32,
    archive: () => schemeArchive(APK_SIGNATURE_V2_ID, crowdedV2()),
  },
  {
    parameter: "max_lineage_nodes",
    maximum: 512,
    selected: 32,
    archive: () =>
      schemeArchive(
        APK_SIGNATURE_V3_ID,
        v3SchemeValue(
          null,
          Array.from({ length: 33 }, () => LEAF_CERTIFICATE),
        ),
      ),
  },
])(
  "refuses one item past $parameter and accepts it when raised",
  async ({ parameter, maximum, selected, archive }) => {
    const path = await write(`${parameter}.apk`, await archive());
    const refused = await provider.inspect({ path });
    if (refused.ok) throw new Error(`Expected a ${parameter} refusal`);
    const error = projectAnalysisError(refused.error);
    expect(error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        resource: "capacity",
        limit: {
          control_kind: "parameter",
          parameter,
          effective_value: selected,
          unit: "count",
          minimum: 1,
          maximum,
          default_value: selected,
          applies_at: "next_call",
        },
      },
    });
    expect(error.details?.reported_limits).toEqual({ [parameter]: selected });
    expect(error.details?.limit).not.toHaveProperty("required_value");
    expect(error.remediation.action).toContain(parameter);
    const raised = await provider.inspect({ path, [parameter]: selected + 1 });
    if (!raised.ok) throw raised.error;
  },
);

it.each([
  {
    name: "signing block pair",
    archive: () => pairArchive(true),
    reason: "pair length out of range",
  },
  {
    name: "directory entry name",
    archive: () => v1EntryArchive(true),
    reason: "central-directory file name runs past the directory",
  },
])(
  "reports an overrun $name as damage before the count limit",
  async ({ archive, reason }) => {
    const path = await write("overrun.apk", await archive());
    const refused = await provider.inspect({ path });
    if (refused.ok) throw new Error("Expected a malformed archive refusal");
    expect(projectAnalysisError(refused.error)).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "malformed",
        reason: expect.stringContaining(reason),
      },
    });
  },
);

const registerSignatureInputAdmissionCases = () => {
  it("keeps only a non-regular path as input; reader I/O and defects are adapter errors", () => {
    const tagOf = (cause: unknown): string =>
      apkSignatureFailure(cause, "/x.apk")._tag;
    expect(
      tagOf(new ArtifactReaderFailure("path", "Expected a regular file")),
    ).toBe("AnalysisInputError");
    for (const reason of ["io", "unavailable"] as const)
      expect(tagOf(new ArtifactReaderFailure(reason, "reader failed"))).toBe(
        "ProviderAdapterError",
      );
    expect(tagOf(new RangeError("boom"))).toBe("ProviderAdapterError");
  });

  it("reports a missing file without leaking the raw errno text", async () => {
    const result = await provider.inspect({ path: join(dir, "absent.apk") });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisInputError");
    const text = JSON.stringify(result.error);
    expect(text).toContain("Selected APK could not be read (ENOENT)");
    expect(text).not.toContain("no such file or directory, lstat");
  });

  it("refuses a non-ZIP file as an unsupported target", async () => {
    const result = await provider.inspect({
      path: await write("plain.bin", "not an archive at all"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it.each(["P", "PK", "PK\x03", "PK\x05"])(
    "reports an APK cut inside %j as a truncated ZIP signature",
    async (signature) => {
      const bytes = Buffer.from(signature, "latin1");
      const result = await provider.inspect({
        path: await write(`cut-signature-${bytes.length}.apk`, bytes),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "truncated",
          format: "zip",
          detail: "APK ends inside its four-byte ZIP signature.",
          offset: 0,
          field: "header",
          extent: { availableBytes: bytes.length, requiredBytes: 4 },
        },
      });
    },
  );

  it.each([4, 21, 22, 29])(
    "reports a ZIP local header cut at byte %i before looking for the directory",
    async (length) => {
      const bytes = Buffer.from(await zipOf(["entry.txt"])).subarray(0, length);
      const result = await provider.inspect({
        path: await write("cut-local.apk", bytes),
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          failure: {
            kind: "truncated",
            format: "zip",
            offset: 0,
            field: "header",
            extent: { availableBytes: length, requiredBytes: 30 },
          },
        },
      });
    },
  );

  it("keeps a short file that starts with a ZIP signature prefix unrecognized", async () => {
    const result = await provider.inspect({
      path: await write("near-signature.apk", "PK example"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "unrecognized", format: "zip" },
    });
  });

  it("reports a damaged supported Zip64 end record as a malformed target while accepting the intact and restored controls", async () => {
    const classic = Buffer.from(await zipOf(["entry.txt"]));
    const endOffset = classic.length - 22;
    expect(classic.readUInt32LE(endOffset)).toBe(0x06054b50);
    const count = classic.readUInt16LE(endOffset + 10);
    const size = classic.readUInt32LE(endOffset + 12);
    const offset = classic.readUInt32LE(endOffset + 16);
    const record = Buffer.from([
      ...u32(0x06064b50),
      ...u64(44),
      ...u16(45),
      ...u16(45),
      ...u32(0),
      ...u32(0),
      ...u64(count),
      ...u64(count),
      ...u64(size),
      ...u64(offset),
    ]);
    const locator = Buffer.from([
      ...u32(0x07064b50),
      ...u32(0),
      ...u64(endOffset),
      ...u32(1),
    ]);
    const end = Buffer.from(classic.subarray(endOffset));
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
    const valid = Buffer.concat([
      classic.subarray(0, endOffset),
      record,
      locator,
      end,
    ]);
    const corrupt = Buffer.from(valid);
    corrupt.writeUInt32LE(0x06064b51, endOffset);
    const restored = Buffer.from(corrupt);
    restored.writeUInt32LE(0x06064b50, endOffset);
    expect(Buffer.compare(restored, valid)).toBe(0);
    for (const [name, bytes] of [
      ["valid", valid],
      ["restored", restored],
    ] as const) {
      const result = await provider.inspect({
        path: await write(`${name}.zip`, bytes),
      });
      expect(result.ok).toBe(true);
    }
    const damaged = await provider.inspect({
      path: await write("damaged.zip", corrupt),
    });
    expect(damaged.ok).toBe(false);
    if (!damaged.ok) {
      expect(damaged.error._tag).toBe("AnalysisTargetFailureError");
      expect(JSON.stringify(damaged.error)).toContain(
        "invalid Zip64 EOCD signature",
      );
    }
  });
};

const registerSigningStructureFailureCases = () => {
  it("reports a malformed signing block as a malformed target", async () => {
    const result = await provider.inspect({
      path: await write(
        "bad.apk",
        syntheticSigned([{ id: V2, value: bogusV2Value() }], {
          corruptLeadingSize: true,
        }),
      ),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it("reports a malformed declared lineage instead of dropping it", async () => {
    const lineage = [...u32(0x3ba06f8c), ...u32(1), ...u32(999)];
    const r = (await reportOf(
      await write(
        "lineage.apk",
        syntheticSigned([{ id: V31, value: v3Value([lineage]) }]),
      ),
    )) as unknown as {
      schemes: { "v3.1": { signers: { rotation: unknown }[] } };
      posture: { strongest_scheme: string };
    };
    expect(r.posture.strongest_scheme).toBe("v3.1");
    expect(r.schemes["v3.1"].signers[0]!.rotation).toEqual({
      present: true,
      lineage: [],
      decode_error: "lineage node truncated",
    });
  });

  it("names v3.1 when its block is malformed", async () => {
    const result = await provider.inspect({
      path: await write(
        "bad31.apk",
        syntheticSigned([{ id: V31, value: Uint8Array.from(u32(77)) }]),
      ),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(result.error)).toContain("Scheme v3.1 block");
  });

  it("refuses a central directory that cannot be walked", async () => {
    const result = await provider.inspect({
      path: await write(
        "badcd.apk",
        syntheticSigned([{ id: V2, value: bogusV2Value() }], { cdEntries: 3 }),
      ),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
    expect(JSON.stringify(result.error)).toContain(
      "Malformed ZIP central directory",
    );
  });

  it("refuses an under-declared entry count rather than hiding v1 signing", async () => {
    const zip = await zipOf([
      "classes.dex",
      "META-INF/MANIFEST.MF",
      "META-INF/CERT.SF",
      "META-INF/CERT.RSA",
    ]);
    const eocd = zip.length - 22;
    zip.set(u16(1), eocd + 8);
    zip.set(u16(1), eocd + 10);
    const result = await provider.inspect({
      path: await write("undercount.apk", zip),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it("says why the digest was not recomputed when the EOCD does not follow the directory", async () => {
    const result = await provider.inspect({
      path: await write(
        "gap.apk",
        syntheticSigned([{ id: V2, value: bogusV2Value() }], {
          gapBeforeEocd: 4,
        }),
      ),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      apkSignatureResultSchema.parse(result.value.result).posture
        .self_consistent,
    ).toBeNull();
    expect(result.value.limitations.at(-1)).toContain(
      "not immediately followed by the end-of-central-directory",
    );
  });

  it("refuses a report that would exceed the output budget before building it", async () => {
    const hugeCert = new Uint8Array(4.5 * 1024 * 1024);
    const signedData = Buffer.concat([
      Buffer.from(seq([BOGUS_DIGEST])),
      lpBuf(lpBuf(hugeCert)),
      Buffer.from(seq([])),
    ]);
    const value = apkSchemeValue(signedData);
    const path = await write("huge.apk", syntheticSigned([{ id: V2, value }]));
    const result = await provider.inspect({ path });
    if (result.ok)
      throw new Error("Accepted a report above the projection limit");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: {
          max_output_bytes:
            APK_SIGNATURE_BUDGETS.max_output_bytes.default_value,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_output_bytes",
          effective_value: APK_SIGNATURE_BUDGETS.max_output_bytes.default_value,
          unit: "bytes",
          minimum: 1,
          maximum: 128 * 1024 * 1024,
          default_value: APK_SIGNATURE_BUDGETS.max_output_bytes.default_value,
          applies_at: "next_call",
        },
      },
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
    const raised = await provider.inspect({
      path,
      max_output_bytes: 20 * 1024 * 1024,
    });
    expect(raised.ok, raised.ok ? "" : raised.error.message).toBe(true);
  });
};

describe("ApkSignatureProvider failure surfaces", () => {
  registerSignatureInputAdmissionCases();
  registerSigningStructureFailureCases();
});

describe("ApkSignatureProvider output budget", () => {
  it("counts the limitations, which repeat archive names, in the output budget", async () => {
    const archive = (trailing: number): Promise<Uint8Array> =>
      zipWith(
        Array.from({ length: 5 }, (_, i) => {
          const stem = `META-INF/${"\u0001".repeat(65_000)}${String(i)}`;
          return [
            { name: `${stem}.SF`, data: "Signature-Version: 1.0" },
            {
              name: `${stem}.RSA`,
              data: Uint8Array.from([
                ...OPENSSL_BLOCK_ISSUER_SERIAL,
                ...new Array<number>(trailing).fill(0),
              ]),
            },
          ];
        }).flat(),
        { dataDescriptor: false },
      );
    const fits = await provider.inspect({
      path: await write("names.apk", await archive(0)),
    });
    expect(fits.ok, fits.ok ? "" : fits.error.message).toBe(true);
    const over = await provider.inspect({
      path: await write("names-noted.apk", await archive(2)),
    });
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.error._tag).toBe("AnalysisResourceConstraintError");
    expect(over.error.message).toContain("output budget");
    const projected = projectAnalysisError(over.error);
    const limit = projected.details?.limit;
    expect(limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_output_bytes",
      effective_value: APK_SIGNATURE_BUDGETS.max_output_bytes.default_value,
      required_value: expect.any(Number),
      applies_at: "next_call",
    });
    if (
      typeof limit !== "object" ||
      limit === null ||
      Array.isArray(limit) ||
      typeof limit.required_value !== "number"
    )
      throw new Error("Expected required_value on exact output budget limit");
    const raised = await provider.inspect({
      path: join(dir, "names-noted.apk"),
      max_output_bytes: limit.required_value,
    });
    expect(raised.ok, raised.ok ? "" : raised.error.message).toBe(true);
  });

  it("enforces and raises max_file_bytes and max_scheme_elements", async () => {
    const smallPath = await write(
      "small-v2.apk",
      syntheticSigned([{ id: V2, value: bogusV2Value() }]),
    );
    const fileRefused = await provider.inspect({
      path: smallPath,
      max_file_bytes: 16,
    });
    expect(fileRefused.ok).toBe(false);
    if (!fileRefused.ok) {
      const projected = projectAnalysisError(fileRefused.error);
      expect(projected).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { max_file_bytes: 16 },
          limit: {
            control_kind: "parameter",
            parameter: "max_file_bytes",
            effective_value: 16,
            required_value: expect.any(Number),
            unit: "bytes",
            minimum: 1,
            maximum: 4 * 1024 * 1024 * 1024,
            default_value: 512 * 1024 * 1024,
            applies_at: "next_call",
          },
        },
      });
      const limit = projected.details?.limit;
      if (
        typeof limit !== "object" ||
        limit === null ||
        Array.isArray(limit) ||
        typeof limit.required_value !== "number"
      )
        throw new Error("Expected required_value on file-size budget limit");
      const raised = await provider.inspect({
        path: smallPath,
        max_file_bytes: limit.required_value,
      });
      expect(raised.ok, raised.ok ? "" : raised.error.message).toBe(true);
    }

    const twoDigests = apkSchemeValue(
      Uint8Array.from([
        ...seq([BOGUS_DIGEST, BOGUS_DIGEST]),
        ...seq([BOGUS_CERT]),
        ...seq([]),
      ]),
    );
    const elemPath = await write(
      "two-digests.apk",
      syntheticSigned([{ id: V2, value: twoDigests }]),
    );
    const elemRefused = await provider.inspect({
      path: elemPath,
      max_scheme_elements: 1,
    });
    expect(elemRefused.ok).toBe(false);
    if (!elemRefused.ok) {
      const projected = projectAnalysisError(elemRefused.error);
      expect(projected).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { max_digests: 1 },
          limit: {
            control_kind: "parameter",
            parameter: "max_scheme_elements",
            effective_value: 1,
            unit: "count",
            minimum: 1,
            maximum: 65_536,
            default_value: 4096,
            applies_at: "next_call",
          },
        },
      });
      expect(projected.details?.limit).not.toHaveProperty("required_value");
    }
    const elemRaised = await provider.inspect({
      path: elemPath,
      max_scheme_elements: 2,
    });
    expect(elemRaised.ok, elemRaised.ok ? "" : elemRaised.error.message).toBe(
      true,
    );
  });
});

it.each([
  { method: 8, padding: 0 },
  { method: 8, padding: 64 * 1024 },
  { method: 99, padding: 0 },
])(
  "limits V1 payload reads for compression method $method and padding $padding",
  async ({ method, padding }) => {
    const name = "META-INF/A.RSA";
    const rawName = Buffer.from(name);
    const uncompressedSize = 150_000;
    const compressed = deflateRawSync(Buffer.alloc(uncompressedSize), {
      level: 0,
    });
    const payload = Buffer.concat([compressed, Buffer.alloc(padding)]);
    const bytes = Buffer.alloc(30 + rawName.length + payload.length);
    const dataStart = 30 + rawName.length;
    bytes.writeUInt32LE(0x04034b50, 0);
    bytes.writeUInt16LE(method, 8);
    bytes.writeUInt32LE(payload.length, 18);
    bytes.writeUInt32LE(uncompressedSize, 22);
    bytes.writeUInt16LE(rawName.length, 26);
    rawName.copy(bytes, 30);
    payload.copy(bytes, dataStart);
    const reads: number[] = [];
    const result = await decodeV1SignerFromReader(
      {
        size: bytes.length,
        readRange: async (offset, length) => {
          if (offset >= dataStart) reads.push(length);
          return bytes.subarray(offset, offset + length);
        },
      },
      {
        signatureFile: "META-INF/A.SF",
        duplicate: null,
        block: {
          name,
          rawName,
          flags: 0,
          method,
          crc32: 0,
          compressedSize: payload.length,
          uncompressedSize,
          localHeaderOffset: 0,
        },
      },
      bytes.length,
    );
    if (method === 8) {
      expect(result.decoded).toMatchObject({
        ok: false,
        error: expect.stringContaining("malformed PKCS#7"),
      });
      expect(reads.length).toBeGreaterThan(1);
      expect(Math.max(...reads)).toBeLessThanOrEqual(64 * 1024);
      const readBytes = reads.reduce((total, count) => total + count, 0);
      expect(readBytes).toBeGreaterThanOrEqual(compressed.length);
      expect(readBytes).toBeLessThanOrEqual(payload.length);
    } else {
      expect(result.decoded).toEqual({
        ok: false,
        error: "compression method 99 is not supported",
      });
      expect(reads).toEqual([]);
    }
  },
);

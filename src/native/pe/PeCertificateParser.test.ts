import { repeatedCertificateSignedData } from "../../../tests/fixtures/peCertificateAllowance.js";
import { parsePeCertificateFixture } from "../../../tests/fixtures/binaryDiagnostics/peCertificates.js";
import { recordedByteSource } from "../../../tests/fixtures/recordedByteSource.js";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  inspectPeCertificatesInputSchema,
  peCertificatesSchema,
} from "../../domain/native/peCertificates.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import {
  peCertificateFixture,
  peWithoutCertificateTableFixture,
  pkcs7DualSignedTimestampedFixture,
  pkcs7SignedDataFixture,
  pkcs7SignedDataIndefiniteEnvelopeFixture,
} from "./PeCertificates.fixture.js";
import {
  parseCertificate,
  PeCertificateAsn1Failure,
  readAsn1,
  type PeSignedAttributeDefect,
} from "./PeCertificateAsn1.js";
import { parsePeCertificatesFromHandle } from "./PeCertificateParser.js";

const ASN1_NODE_BUDGET = 16_384;
const ASN1_DEPTH_BUDGET = 64;
const MAX_OID_BYTES = 256;
const MAX_OID_ARC_BYTES = 32;
const MAX_DECODED_NAME_BYTES = 65_536;

const defaults = inspectPeCertificatesInputSchema.parse({
  path: "/artifacts/app.exe",
});

const parse = (bytes: Buffer) => parsePeCertificateFixture(bytes, defaults);

const tableFailure = (
  kind: "malformed" | "truncated" | "unsupported",
  detail: RegExp,
  facts: Readonly<Record<string, unknown>> = {},
) =>
  expect.objectContaining({
    name: "ParseFailureError",
    failure: expect.objectContaining({
      kind,
      format: "pe-certificate-table",
      detail: expect.stringMatching(detail),
      ...facts,
    }),
  });

it("reads PE32 and PE32+ PKCS#7 certificate tables", async () => {
  for (const plus of [false, true]) {
    const bytes = peCertificateFixture(plus);
    const report = await parse(bytes);
    expect(report.format).toBe(plus ? "pe32-plus" : "pe32");
    expect(report.table).not.toBeNull();
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({
      revision: 0x0200,
      certificate_type: 2,
      certificate_type_name: "pkcs7",
    });
    expect(report.entries[0]?.pkcs7).toMatchObject({
      content_type_oid: "1.2.840.113549.1.7.2",
      content_type_name: "signedData",
      digest_algorithm_oids: ["2.16.840.1.101.3.4.2.1"],
    });
    const certificate = report.entries[0]?.pkcs7?.certificates[0];
    expect(certificate?.serial_hex).toBe("11223344");
    expect(certificate?.subject.text).toContain("commonName=REA Fixture");
    expect(certificate?.not_before).toBe("250101000000Z");
    expect(report.entries[0]?.pkcs7?.signers[0]).toMatchObject({
      serial_hex: "11223344",
      subject_key_identifier_hex: null,
    });
    expect(peCertificatesSchema.safeParse(report).success).toBe(true);
    expect(report.coverage).toEqual({
      status: "complete",
      examined_entries: 1,
      certificates: 1,
    });
  }
});

it("reads distant PE headers and certificates without reading the intervening image", async () => {
  const fixture = peCertificateFixture(true);
  const peAt = 0x4000;
  const headersEnd = peAt + 0x180;
  const tableAt = 2 * 1024 * 1024;
  const table = fixture.subarray(0x200);
  const bytes = Buffer.alloc(tableAt + table.length);
  fixture.copy(bytes, 0, 0, 0x80);
  fixture.copy(bytes, peAt, 0x80, 0x200);
  table.copy(bytes, tableAt);
  bytes.writeUInt32LE(peAt, 60);
  bytes.writeUInt32LE(headersEnd, peAt + 24 + 60);
  bytes.writeUInt32LE(tableAt, peAt + 24 + 112 + 4 * 8);

  const buffered = await parse(bytes);
  expect(buffered.entries).toHaveLength(1);
  expect(buffered.table).toEqual({
    location: { offset: tableAt, bytes: table.length },
    data_directory_location: { offset: peAt + 24 + 112 + 4 * 8, bytes: 8 },
  });
  const reads: { offset: number; length: number }[] = [];
  const streamed = await parsePeCertificatesFromHandle(
    {
      sha256: buffered.artifact.sha256,
      ...recordedByteSource(bytes, bytes.subarray(0, 4096), reads),
    },
    buffered.artifact,
    defaults,
  );
  expect(streamed).toEqual(buffered);
  expect(reads.slice(0, -1).length).toBeGreaterThan(0);
  expect(
    reads
      .slice(0, -1)
      .every(
        ({ offset, length }) => offset >= peAt && offset + length <= headersEnd,
      ),
  ).toBe(true);
  expect(reads.at(-1)).toEqual({ offset: tableAt, length: table.length });
});

it("reports unsigned attribute OIDs and incomplete nested coverage", async () => {
  const types = [
    [1, 3, 6, 1, 4, 1, 311, 3, 3, 1],
    [1, 3, 6, 1, 4, 1, 311, 2, 4, 1],
  ];
  for (const plus of [false, true]) {
    const report = peCertificatesSchema.parse(
      await parse(
        peCertificateFixture(
          plus,
          pkcs7SignedDataFixture(undefined, undefined, undefined, types),
        ),
      ),
    );
    expect(
      report.entries[0]?.pkcs7?.signers[0]?.unsigned_attribute_oids,
    ).toEqual(["1.3.6.1.4.1.311.3.3.1", "1.3.6.1.4.1.311.2.4.1"]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      certificates: 1,
    });
    expect(report.limitations).toContain(
      "Signer unsigned attribute contents are not decoded; nested signatures and timestamp token certificates and times may be omitted.",
    );
    const control = await parse(peCertificateFixture(plus));
    expect(
      control.entries[0]?.pkcs7?.signers[0]?.unsigned_attribute_oids,
    ).toBeNull();
    expect(control.coverage.status).toBe("complete");
  }
});

it("refuses a signer that omits unsigned_attribute_oids", async () => {
  const report = await parse(peCertificateFixture(false));
  const [entry] = report.entries;
  const [signer] = entry?.pkcs7?.signers ?? [];
  if (entry?.pkcs7 === undefined || entry.pkcs7 === null || !signer)
    throw new Error("Fixture has no PKCS#7 signer");
  const { unsigned_attribute_oids: _omitted, ...withoutField } = signer;
  const refused = peCertificatesSchema.safeParse({
    ...report,
    entries: [{ ...entry, pkcs7: { ...entry.pkcs7, signers: [withoutField] } }],
  });
  expect(refused.success).toBe(false);
  expect(refused.error?.issues).toContainEqual(
    expect.objectContaining({
      path: ["entries", 0, "pkcs7", "signers", 0, "unsigned_attribute_oids"],
    }),
  );
});

it.each([false, true])(
  "rejects a misaligned certificate table (PE32+ = %s)",
  async (plus) => {
    const aligned = peCertificateFixture(plus, undefined, undefined, true);
    expect((await parse(aligned)).coverage.status).toBe("complete");
    const shifted = Buffer.concat([
      aligned.subarray(0, 0x200),
      Buffer.alloc(1),
      aligned.subarray(0x200),
    ]);
    shifted.writeUInt32LE(0x201, 0x98 + (plus ? 112 : 96) + 4 * 8);
    await expect(parse(shifted)).rejects.toThrow(
      /certificate table offset.*aligned/u,
    );
  },
);

it("names the declared range when the certificate table leaves the file", async () => {
  const bytes = peCertificateFixture();
  const directoryAt = 0x98 + 96 + 4 * 8;
  const offset = bytes.readUInt32LE(directoryAt);
  const size = bytes.readUInt32LE(directoryAt + 4);
  bytes.writeUInt32LE(size + 8, directoryAt + 4);
  await expect(parse(bytes)).rejects.toThrow(
    tableFailure(
      "truncated",
      new RegExp(
        `PE certificate table range leaves the artifact\\. Declared range: offset 512, size ${String(size + 8)}\\.`,
        "u",
      ),
      {
        offset,
        field: "certificate table",
        extent: {
          availableBytes: bytes.length - offset,
          requiredBytes: size + 8,
        },
      },
    ),
  );
});

it("accepts only zero eight-byte alignment padding included in dwLength", async () => {
  for (const plus of [false, true]) {
    const bytes = peCertificateFixture(plus, undefined, undefined, true);
    const originalDigest = createHash("sha256").update(bytes).digest("hex");
    const encodedPayload = pkcs7SignedDataFixture();
    const report = await parse(bytes);
    expect(report.artifact.sha256).toBe(originalDigest);
    expect(report.artifact.bytes).toBe(bytes.length);
    expect(report.format).toBe(plus ? "pe32-plus" : "pe32");
    expect(report.entries[0]).toMatchObject({
      location: { offset: 0x200, bytes: bytes.readUInt32LE(0x200) },
      length: bytes.readUInt32LE(0x200),
      payload: {
        location: { offset: 0x208, bytes: encodedPayload.length },
        bytes: encodedPayload.length,
        sha256: createHash("sha256").update(encodedPayload).digest("hex"),
      },
    });
    expect(report.coverage).toEqual({
      status: "complete",
      examined_entries: 1,
      certificates: 1,
    });
    expect(report.entries[0]?.pkcs7?.certificates).toHaveLength(1);
    expect(report.entries[0]?.pkcs7?.signers).toHaveLength(1);
  }
});

it.each([false, true])(
  "rejects incomplete final alignment without rejecting complete entries (PE32+ = %s)",
  async (plus) => {
    for (const type of [0x0001, 0x0002]) {
      const gaps = new Set<number>();
      for (let size = 1; size <= 32; size += 1) {
        const payload = pkcs7SignedDataFixture("x".repeat(size));
        const bytes = peCertificateFixture(plus, payload, type);
        const directoryAt = 0x98 + (plus ? 112 : 96) + 4 * 8;
        const tableSize = bytes.readUInt32LE(directoryAt + 4);
        const length = bytes.readUInt32LE(0x200);
        const gap = tableSize - length;
        if (gaps.has(gap)) continue;
        gaps.add(gap);
        const report = await parse(bytes);
        expect(report.coverage.status).toBe("complete");
        expect(report.entries[0]?.length).toBe(length);
        expect(report.entries[0]?.payload.bytes).toBe(payload.length);
        for (let missing = 1; missing <= gap; missing += 1) {
          const truncated = Buffer.from(bytes);
          truncated.writeUInt32LE(tableSize - missing, directoryAt + 4);
          expect(length).toBeLessThanOrEqual(tableSize - missing);
          await expect(parse(truncated)).rejects.toThrow(
            tableFailure("truncated", /alignment padding is truncated/u, {
              offset: 0x200 + length,
              field: "WIN_CERTIFICATE alignment padding",
              extent: {
                availableBytes: gap - missing,
                requiredBytes: gap,
              },
            }),
          );
        }
      }
      expect([...gaps].sort((left, right) => left - right)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7,
      ]);
    }
  },
);

it.each([false, true])(
  "reads all counted alignment gaps and consecutive entries (PE32+ = %s)",
  async (plus) => {
    const gaps = new Set<number>();
    for (let size = 1; size <= 32; size += 1) {
      const payload = pkcs7SignedDataFixture("x".repeat(size));
      const gap = (8 - ((8 + payload.length) % 8)) % 8;
      if (gaps.has(gap)) continue;
      gaps.add(gap);
      const single = peCertificateFixture(plus, payload, 2, true);
      const table = single.subarray(0x200);
      const bytes = Buffer.concat([single, table]);
      const directoryAt = 0x98 + (plus ? 112 : 96) + 4 * 8;
      bytes.writeUInt32LE(table.length * 2, directoryAt + 4);
      const report = peCertificatesSchema.parse(await parse(bytes));
      expect(report.coverage).toEqual({
        status: "complete",
        examined_entries: 2,
        certificates: 2,
      });
      for (const [index, entry] of report.entries.entries()) {
        expect(entry.location).toEqual({
          offset: 0x200 + index * table.length,
          bytes: table.length,
        });
        expect(entry.payload.bytes).toBe(payload.length);
        expect(entry.payload.sha256).toBe(
          createHash("sha256").update(payload).digest("hex"),
        );
        expect(entry.pkcs7?.signers).toHaveLength(1);
      }
    }
    expect([...gaps].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  },
);

it("rejects nonzero or excessive bytes after the encoded PKCS#7 value", async () => {
  const payload = pkcs7SignedDataFixture();
  const nonzero = peCertificateFixture(false, payload, 2, true);
  nonzero[0x200 + 8 + payload.length] = 1;
  await expect(parse(nonzero)).rejects.toThrow(
    /invalid PKCS#7 alignment padding/u,
  );

  const extra = peCertificateFixture(
    false,
    Buffer.concat([payload, Buffer.alloc(8)]),
    2,
  );
  await expect(parse(extra)).rejects.toThrow(
    /invalid PKCS#7 alignment padding/u,
  );
});

it("reads BER indefinite constructed ContentInfo and preserves certificate bytes", async () => {
  const payload = pkcs7SignedDataIndefiniteEnvelopeFixture();
  const root = readAsn1(payload);
  const certificate = root.children[1]?.children[0]?.children[3]?.children[0];
  if (certificate === undefined)
    throw new Error("Fixture certificate was not decoded");
  const report = await parse(peCertificateFixture(false, payload));
  const decoded = report.entries[0]?.pkcs7?.certificates[0];
  expect(decoded).toMatchObject({
    location: {
      offset: 0x200 + 8 + certificate.start,
      bytes: certificate.end - certificate.start,
    },
    serial_hex: "11223344",
  });
  expect(decoded?.der_sha256).toBe(
    createHash("sha256")
      .update(payload.subarray(certificate.start, certificate.end))
      .digest("hex"),
  );
});

it("retains certificate and signer facts for ASCII TeletexString names", async () => {
  const payload = pkcs7SignedDataFixture("Plain Name", "Plain Org");
  const root = readAsn1(payload);
  const markTeletexNames = (node: ReturnType<typeof readAsn1>): void => {
    if (node.tag === 0x0c) payload[node.start] = 0x14;
    for (const child of node.children) markTeletexNames(child);
  };
  markTeletexNames(root);

  const report = await parse(peCertificateFixture(false, payload));
  expect(report.coverage).toMatchObject({
    status: "complete",
    certificates: 1,
  });
  expect(report.entries[0]?.pkcs7?.certificates[0]).toMatchObject({
    issuer: { text: "commonName=Plain Name, organizationName=Plain Org" },
    subject: { text: "commonName=Plain Name, organizationName=Plain Org" },
  });
  expect(report.entries[0]?.pkcs7?.signers[0]?.issuer?.text).toBe(
    "commonName=Plain Name, organizationName=Plain Org",
  );
  expect(report.limitations).toContainEqual(
    expect.stringMatching(/TeletexString.*ISO.8859.1.*not a full T.61/iu),
  );
});

it("reads TeletexString accents as ISO 8859-1 compatibility text", async () => {
  const payload = pkcs7SignedDataFixture("é");
  const nameAt = payload.indexOf(Buffer.from([0x0c, 0x02, 0xc3, 0xa9]));
  expect(nameAt).toBeGreaterThanOrEqual(0);
  Buffer.from([0x14, 0x02, 0xc2, 0x65]).copy(payload, nameAt);
  const report = await parse(peCertificateFixture(false, payload));
  expect(report.entries[0]?.pkcs7?.certificates[0]?.issuer.text).toBe(
    "commonName=Âe, organizationName=REA Tests",
  );
  expect(report.limitations).toContainEqual(
    expect.stringMatching(/TeletexString.*ISO.8859.1.*not a full T.61/iu),
  );
});

it("rejects a non-minimal PKCS#7 content OID", async () => {
  const payload = pkcs7SignedDataIndefiniteEnvelopeFixture();
  expect([...payload.subarray(0, 5)]).toEqual([0x30, 0x80, 0x06, 0x09, 0x2a]);
  const malformed = Buffer.concat([
    payload.subarray(0, 3),
    Buffer.from([0x0a, 0x80]),
    payload.subarray(4),
  ]);
  await expect(parse(peCertificateFixture(false, malformed))).rejects.toThrow(
    tableFailure("malformed", /Non-minimal OBJECT IDENTIFIER/u),
  );
});

it("inventories repeated certificates within both decoder allowances", async () => {
  const report = await parse(
    peCertificateFixture(false, repeatedCertificateSignedData(200)),
  );
  expect(report.entries[0]?.pkcs7?.certificates).toHaveLength(200);
});

it.each([
  ["primitive", 0x04],
  ["constructed", 0x24],
] as const)(
  "rejects a high-bit four-octet BER length on a %s SignerInfo signature",
  async (_kind, tag) => {
    const payload = pkcs7SignedDataFixture(
      "REA Fixture",
      "REA Tests",
      Buffer.from([tag, 0x84, 0x80, 0, 0, 0]),
    );
    await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
      /PKCS#7 signedData is malformed: ASN\.1 value exceeds its parent\./u,
    );
  },
);

it("matches nested indefinite constructed values and rejects invalid EOC forms", () => {
  const nested = readAsn1(
    Buffer.from([0x30, 0x80, 0x30, 0x80, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00]),
  );
  expect(nested).toMatchObject({
    lengthForm: "indefinite",
    end: 10,
    contentEnd: 8,
    content: Buffer.from([0x30, 0x80, 0x05, 0x00, 0x00, 0x00]),
    children: [
      {
        lengthForm: "indefinite",
        end: 8,
        contentEnd: 6,
        content: Buffer.from([0x05, 0x00]),
        children: [{ tag: 0x05, lengthForm: "definite", end: 6 }],
      },
    ],
  });
  expect(() => readAsn1(Buffer.from([0x04, 0x80, 0x00, 0x00]))).toThrow(
    /Primitive ASN.1 values cannot use indefinite length/u,
  );
  expect(() => readAsn1(Buffer.from([0x30, 0x02, 0x00, 0x00]))).toThrow(
    /Unexpected end-of-contents/u,
  );
  expect(() => readAsn1(Buffer.from([0x30, 0x80, 0x05, 0x00]))).toThrow(
    /no end-of-contents marker/u,
  );
  expect(() =>
    parseCertificate(readAsn1(Buffer.from([0x30, 0x80, 0x00, 0x00]))),
  ).toThrow(/X.509 Certificate must use definite DER length encoding/u);
});

it("reports an absent security directory without claiming the image is unsigned", async () => {
  const report = await parse(peWithoutCertificateTableFixture());
  expect(report.table).toBeNull();
  expect(report.entries).toEqual([]);
  expect(report.limitations[0]).toMatch(
    /IMAGE_DIRECTORY_ENTRY_SECURITY is absent/u,
  );
});

const securityDirectoryAt = 0x98 + 96 + 4 * 8;

it("fails truncated WIN_CERTIFICATE payloads without partial success", async () => {
  const bytes = peCertificateFixture();
  const tableOffset = bytes.readUInt32LE(0x80 + 24 + 96 + 32);
  bytes.writeUInt32LE(4, tableOffset);
  await expect(parse(bytes)).rejects.toThrow(
    tableFailure("malformed", /dwLength is shorter than its header/u),
  );

  const overlong = peCertificateFixture();
  const overlongTableOffset = overlong.readUInt32LE(securityDirectoryAt);
  const tableSize = overlong.readUInt32LE(securityDirectoryAt + 4);
  overlong.writeUInt32LE(tableSize + 1, overlongTableOffset);
  await expect(parse(overlong)).rejects.toThrow(
    /dwLength exceeds the certificate table/u,
  );
});

it("rejects short and unaligned security directory sizes as truncated entries", async () => {
  for (const size of [4, 7]) {
    const bytes = peCertificateFixture();
    const tableOffset = bytes.readUInt32LE(securityDirectoryAt);
    bytes.writeUInt32LE(size, securityDirectoryAt + 4);
    bytes.fill(0, tableOffset, tableOffset + size);
    await expect(parse(bytes)).rejects.toThrow(
      tableFailure("truncated", /header is truncated/u, {
        offset: tableOffset,
        field: "WIN_CERTIFICATE header",
        extent: { availableBytes: size, requiredBytes: 8 },
      }),
    );
  }
  const bytes = peCertificateFixture();
  const tableOffset = bytes.readUInt32LE(securityDirectoryAt);
  const tableSize = bytes.readUInt32LE(securityDirectoryAt + 4);
  const extended = Buffer.concat([bytes, Buffer.alloc(4)]);
  extended.writeUInt32LE(tableSize + 4, securityDirectoryAt + 4);
  expect(extended.readUInt32LE(tableOffset)).toBeGreaterThan(0);
  await expect(parse(extended)).rejects.toThrow(
    tableFailure("truncated", /header is truncated/u, {
      offset: tableOffset + tableSize,
      field: "WIN_CERTIFICATE header",
      extent: { availableBytes: 4, requiredBytes: 8 },
    }),
  );
});

it("fails PKCS#7 payloads that are not signedData", async () => {
  const bytes = peCertificateFixture(false, Buffer.from("not-pkcs7"), 0x0002);
  await expect(parse(bytes)).rejects.toThrow(
    tableFailure("malformed", /PKCS#7 signedData is malformed/u),
  );
});

it("keeps unknown certificate types as payload hashes without PKCS#7 projection", async () => {
  const payload = pkcs7SignedDataFixture();
  const report = await parse(peCertificateFixture(false, payload, 0x0001));
  expect(report.entries[0]).toMatchObject({
    certificate_type_name: "x509",
    pkcs7: null,
  });
  expect(report.entries[0]?.payload.sha256).toBe(
    createHash("sha256").update(payload).digest("hex"),
  );
});

const der = (tag: number, content: Buffer): Buffer => {
  const length = content.length;
  const header =
    length < 0x80
      ? Buffer.from([tag, length])
      : length <= 0xff
        ? Buffer.from([tag, 0x81, length])
        : length <= 0xffff
          ? Buffer.from([tag, 0x82, length >> 8, length & 0xff])
          : Buffer.from([
              tag,
              0x83,
              length >> 16,
              (length >> 8) & 0xff,
              length & 0xff,
            ]);
  return Buffer.concat([header, content]);
};
const derSeq = (...children: Buffer[]) => der(0x30, Buffer.concat(children));
const derSet = (...children: Buffer[]) => der(0x31, Buffer.concat(children));
const derInt = (value: number) => der(0x02, Buffer.from([value]));
const SIGNED_DATA_OID = Buffer.from([
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02,
]);
const DATA_OID = Buffer.from([
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01,
]);
const SHA256_ALG = derSeq(
  Buffer.from([
    0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
  ]),
);
const contentInfo = (signedData: Buffer) =>
  derSeq(SIGNED_DATA_OID, der(0xa0, signedData));

it.each([
  "certificateSignature",
  "subjectPublicKey",
  "digest",
  "signerDigest",
  "signerSignature",
] as const)(
  "rejects extra AlgorithmIdentifier fields in %s",
  async (target) => {
    const malformed = derSeq(
      Buffer.from([0x06, 2, 0x2a, 3]),
      der(0x05, Buffer.alloc(0)),
      der(0x05, Buffer.alloc(0)),
    );
    const payload = pkcs7SignedDataFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      { [target]: malformed },
    );
    await expect(
      parse(peCertificateFixture(false, payload)),
    ).rejects.toMatchObject({
      failure: { kind: "malformed", format: "pe-certificate-table" },
    });
  },
);

it("preserves digest identifiers with absent parameters", async () => {
  const payload = pkcs7SignedDataFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    { digest: SHA256_ALG, signerDigest: SHA256_ALG },
  );
  const report = await parse(peCertificateFixture(true, payload));
  expect(report.entries[0]?.pkcs7?.digest_algorithm_oids).toEqual([
    "2.16.840.1.101.3.4.2.1",
  ]);
  expect(report.coverage.status).toBe("complete");
});

it.each(["null", "constructed"] as const)(
  "preserves one opaque %s parameter in generic algorithm identifiers",
  async (kind) => {
    const parameter =
      kind === "null"
        ? der(0x05, Buffer.alloc(0))
        : derSeq(derInt(1), derInt(2));
    const identifier = derSeq(Buffer.from([0x06, 2, 0x2a, 3]), parameter);
    const payload = pkcs7SignedDataFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        certificateSignature: identifier,
        subjectPublicKey: identifier,
        digest: identifier,
        signerDigest: identifier,
        signerSignature: identifier,
      },
    );
    const report = await parse(peCertificateFixture(false, payload));
    expect(report.coverage.status).toBe("complete");
    expect(report.entries[0]?.pkcs7).toMatchObject({
      digest_algorithm_oids: ["1.2.3"],
      certificates: [{ signature_algorithm_oid: "1.2.3" }],
      signers: [
        { digest_algorithm_oid: "1.2.3", signature_algorithm_oid: "1.2.3" },
      ],
    });
  },
);

it("rejects extra ContentInfo and signedData wrapper values", async () => {
  const valid = pkcs7SignedDataFixture();
  const root = readAsn1(valid);
  const type = root.children[0];
  const content = root.children[1];
  const signedData = content?.children[0];
  if (type === undefined || content === undefined || signedData === undefined)
    throw new Error("fixture ContentInfo was not decoded");
  const typeBytes = valid.subarray(type.start, type.end);
  const contentBytes = valid.subarray(content.start, content.end);
  const signedBytes = valid.subarray(signedData.start, signedData.end);
  const nul = der(0x05, Buffer.alloc(0));
  await expect(
    parse(peCertificateFixture(false, derSeq(typeBytes, contentBytes, nul))),
  ).rejects.toThrow(/ContentInfo has unexpected trailing fields/u);
  await expect(
    parse(
      peCertificateFixture(
        false,
        derSeq(typeBytes, der(0xa0, Buffer.concat([signedBytes, nul]))),
      ),
    ),
  ).rejects.toThrow(/signedData content has unexpected trailing fields/u);
});

it("fails signedData that omits encapContentInfo and signerInfos", async () => {
  const truncated = contentInfo(derSeq(derInt(1), derSet()));
  await expect(parse(peCertificateFixture(false, truncated))).rejects.toThrow(
    /encapContentInfo/u,
  );
});

it("fails a SignerInfo without its signature", async () => {
  const signer = derSeq(
    derInt(1),
    derSeq(derSeq(), derInt(1)),
    SHA256_ALG,
    SHA256_ALG,
  );
  const payload = contentInfo(
    derSeq(derInt(1), derSet(SHA256_ALG), derSeq(DATA_OID), derSet(signer)),
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /signature OCTET STRING/u,
  );
});

it("fails a SignerInfo whose signature bytes were removed", async () => {
  const signer = derSeq(
    derInt(1),
    derSeq(derSeq(), derInt(1)),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.alloc(0)),
  );
  const payload = contentInfo(
    derSeq(derInt(1), derSet(SHA256_ALG), derSeq(DATA_OID), derSet(signer)),
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /signature OCTET STRING is empty/u,
  );
});

it("fails signedData whose signerInfos set is empty", async () => {
  const payload = contentInfo(
    derSeq(derInt(1), derSet(SHA256_ALG), derSeq(DATA_OID), derSet()),
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /no SignerInfo/u,
  );
});

const CONTENT_TYPE = "1.2.840.113549.1.9.3";
const MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const SIGNING_TIME = "1.2.840.113549.1.9.5";
const signedAttributeType = (last: number) =>
  der(
    0x06,
    Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, last]),
  );
const contentTypeAttribute = (value: Buffer) =>
  derSeq(signedAttributeType(3), derSet(value));
const messageDigestAttribute = derSeq(
  signedAttributeType(4),
  derSet(der(0x04, Buffer.alloc(32))),
);
const SPC_INDIRECT_DATA_OID = der(
  0x06,
  Buffer.from([0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0x37, 0x02, 0x01, 0x04]),
);
const parseSignerWith = (
  eContentType: Buffer,
  attributes: Buffer[] | null,
  signedAttrsTag = 0xa0,
) =>
  parse(
    peCertificateFixture(
      false,
      contentInfo(
        derSeq(
          derInt(1),
          derSet(SHA256_ALG),
          derSeq(eContentType),
          derSet(
            derSeq(
              derInt(1),
              derSeq(derSeq(), derInt(1)),
              SHA256_ALG,
              ...(attributes === null
                ? []
                : [der(signedAttrsTag, Buffer.concat(attributes))]),
              SHA256_ALG,
              der(0x04, Buffer.from([1])),
            ),
          ),
        ),
      ),
    ),
  );
const rejectsSignedAttribute = (
  pending: Promise<unknown>,
  signedAttribute: PeSignedAttributeDefect | null,
  detail = /./u,
) =>
  expect(pending).rejects.toThrow(
    expect.objectContaining({
      name: "ParseFailureError",
      failure: expect.objectContaining({
        kind: "malformed",
        detail: expect.stringMatching(detail),
      }),
      cause: expect.objectContaining({ signedAttribute }),
    }),
  );

it("requires content-type and message-digest signed attributes", async () => {
  const contentType = contentTypeAttribute(DATA_OID);
  const digest = der(0x04, Buffer.alloc(32));
  const signingTime = derSeq(
    signedAttributeType(5),
    derSet(der(0x17, Buffer.from("250101000000Z"))),
  );
  const report = (...attributes: Buffer[]) =>
    parseSignerWith(DATA_OID, attributes);
  const cases: [Buffer[], PeSignedAttributeDefect][] = [
    [[], { reason: "missing", attribute: CONTENT_TYPE }],
    [[messageDigestAttribute], { reason: "missing", attribute: CONTENT_TYPE }],
    [[contentType], { reason: "missing", attribute: MESSAGE_DIGEST }],
    [
      [contentType, derSeq(signedAttributeType(4))],
      { reason: "malformed", attribute: MESSAGE_DIGEST },
    ],
    [
      [contentType, messageDigestAttribute, contentType],
      { reason: "repeated", attribute: CONTENT_TYPE },
    ],
    [
      [contentType, derSeq(signedAttributeType(4), derSet())],
      { reason: "invalid-value", attribute: MESSAGE_DIGEST },
    ],
    [
      [contentType, derSeq(signedAttributeType(4), derSet(digest, digest))],
      { reason: "invalid-value", attribute: MESSAGE_DIGEST },
    ],
    [
      [derSeq(signedAttributeType(3), derSet(digest)), messageDigestAttribute],
      { reason: "invalid-value", attribute: CONTENT_TYPE },
    ],
    ...[Buffer.alloc(0), Buffer.from([0x81])].map(
      (oid): [Buffer[], PeSignedAttributeDefect] => [
        [
          derSeq(signedAttributeType(3), derSet(der(0x06, oid))),
          messageDigestAttribute,
        ],
        { reason: "invalid-value", attribute: CONTENT_TYPE },
      ],
    ),
    [
      [contentType, messageDigestAttribute, derSeq(signedAttributeType(5))],
      { reason: "malformed", attribute: SIGNING_TIME },
    ],
    [
      [contentType, messageDigestAttribute, derSeq(derInt(5), derSet())],
      { reason: "malformed", attribute: null },
    ],
    [
      [
        contentType,
        messageDigestAttribute,
        derSeq(der(0x06, Buffer.alloc(0)), derSet()),
      ],
      { reason: "malformed", attribute: null },
    ],
    [
      [
        contentType,
        messageDigestAttribute,
        derSeq(signedAttributeType(5), derSet(), derInt(1)),
      ],
      { reason: "malformed", attribute: SIGNING_TIME },
    ],
  ];
  for (const [attributes, signedAttribute] of cases)
    await rejectsSignedAttribute(report(...attributes), signedAttribute);
  for (const optional of [
    signingTime,
    derSeq(signedAttributeType(5), derSet(derInt(7))),
    derSeq(der(0x06, Buffer.from([0x2a, 0x03, 0x04])), derSet()),
  ])
    expect(
      (await report(messageDigestAttribute, optional, contentType)).entries[0]
        ?.pkcs7?.signers[0]?.authenticated_attributes,
    ).toBe(true);
});

it("matches signed attributes to the encapsulated content type", async () => {
  const dataContentType = contentTypeAttribute(DATA_OID);
  const indirectContentType = contentTypeAttribute(SPC_INDIRECT_DATA_OID);
  const cases: [Buffer, Buffer[] | null, PeSignedAttributeDefect][] = [
    // RFC 5652 11.1: the content-type value is the eContentType.
    [
      DATA_OID,
      [indirectContentType, messageDigestAttribute],
      { reason: "mismatched", attribute: CONTENT_TYPE },
    ],
    [
      SPC_INDIRECT_DATA_OID,
      [dataContentType, messageDigestAttribute],
      { reason: "mismatched", attribute: CONTENT_TYPE },
    ],
    // RFC 5652 5.3: signedAttrs may be omitted only for id-data.
    [SPC_INDIRECT_DATA_OID, null, { reason: "absent", attribute: null }],
    [
      SPC_INDIRECT_DATA_OID,
      [dataContentType],
      { reason: "missing", attribute: MESSAGE_DIGEST },
    ],
  ];
  for (const [eContentType, attributes, signedAttribute] of cases)
    await rejectsSignedAttribute(
      parseSignerWith(eContentType, attributes),
      signedAttribute,
    );
  const accepted: [Buffer, Buffer[] | null, boolean][] = [
    [
      SPC_INDIRECT_DATA_OID,
      [indirectContentType, messageDigestAttribute],
      true,
    ],
    [DATA_OID, null, false],
  ];
  for (const [eContentType, attributes, authenticated] of accepted)
    expect(
      (await parseSignerWith(eContentType, attributes)).entries[0]?.pkcs7
        ?.signers[0]?.authenticated_attributes,
    ).toBe(authenticated);
  await rejectsSignedAttribute(
    parseSignerWith(der(0x06, Buffer.alloc(0)), [
      dataContentType,
      messageDigestAttribute,
    ]),
    null,
    /Empty OBJECT IDENTIFIER/u,
  );
  const unknown = derSeq(der(0x06, Buffer.from([0x2a, 0x03, 0x04])), derSet());
  expect(
    (
      await parseSignerWith(DATA_OID, [
        dataContentType,
        unknown,
        messageDigestAttribute,
        unknown,
      ])
    ).entries[0]?.pkcs7?.signers[0]?.authenticated_attributes,
  ).toBe(true);
  const longArc = Buffer.concat([
    Buffer.from([0x2a]),
    Buffer.alloc(32, 0x81),
    Buffer.from([0x01]),
  ]);
  await expect(
    parseSignerWith(DATA_OID, [
      dataContentType,
      messageDigestAttribute,
      derSeq(der(0x06, longArc), derSet()),
    ]),
  ).rejects.toThrow(
    expect.objectContaining({
      exhausted: { allowance: "oid-arc-bytes", limit: 32 },
      signedAttribute: null,
    }),
  );
  await rejectsSignedAttribute(
    parseSignerWith(
      SPC_INDIRECT_DATA_OID,
      [indirectContentType, messageDigestAttribute],
      0x31,
    ),
    null,
    /missing its signature OCTET STRING/u,
  );
});

it("keeps subjectKeyIdentifier bytes on the signer", async () => {
  const ski = Buffer.from([0x00, 0xab, 0xcd]);
  const signer = derSeq(
    derInt(3),
    der(0x80, ski),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.from([1])),
  );
  const payload = contentInfo(
    derSeq(derInt(1), derSet(SHA256_ALG), derSeq(DATA_OID), derSet(signer)),
  );
  const report = await parse(peCertificateFixture(false, payload));
  expect(report.entries[0]?.pkcs7?.signers[0]).toMatchObject({
    issuer: null,
    serial_hex: null,
    subject_key_identifier_hex: "00abcd",
  });
  expect(peCertificatesSchema.safeParse(report).success).toBe(true);
  const empty = derSeq(
    derInt(3),
    der(0x80, Buffer.alloc(0)),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.from([1])),
  );
  await expect(
    parse(
      peCertificateFixture(
        false,
        contentInfo(
          derSeq(
            derInt(1),
            derSet(SHA256_ALG),
            derSeq(DATA_OID),
            derSet(empty),
          ),
        ),
      ),
    ),
  ).rejects.toThrow(/subjectKeyIdentifier is empty/u);
  const wide = der(0x80, Buffer.alloc(MAX_DECODED_NAME_BYTES / 2 + 1, 0x11));
  await expect(
    parse(
      peCertificateFixture(
        false,
        contentInfo(
          derSeq(
            derInt(1),
            derSet(SHA256_ALG),
            derSeq(DATA_OID),
            derSet(
              derSeq(
                derInt(3),
                wide,
                SHA256_ALG,
                SHA256_ALG,
                der(0x04, Buffer.from([1])),
              ),
            ),
          ),
        ),
      ),
    ),
  ).rejects.toThrow(/decoded budget/u);
});

it("rejects a SignerInfo version that does not match its sid", async () => {
  const payload = (version: number, sid: Buffer) =>
    contentInfo(
      derSeq(
        derInt(1),
        derSet(SHA256_ALG),
        derSeq(DATA_OID),
        derSet(
          derSeq(
            derInt(version),
            sid,
            SHA256_ALG,
            SHA256_ALG,
            der(0x04, Buffer.from([1])),
          ),
        ),
      ),
    );
  const issuerAndSerial = derSeq(derSeq(), derInt(1));
  const ski = der(0x80, Buffer.from([0xab]));
  for (const [version, sid] of [
    [3, issuerAndSerial],
    [2, issuerAndSerial],
    [1, ski],
  ] as const)
    await expect(
      parse(peCertificateFixture(false, payload(version, sid))),
    ).rejects.toThrow(/SignerInfo version must be [13] with/u);
  for (const [version, sid] of [
    [1, issuerAndSerial],
    [3, ski],
  ] as const)
    expect(
      (await parse(peCertificateFixture(false, payload(version, sid))))
        .entries[0]?.pkcs7?.signers,
    ).toHaveLength(1);
});

const malformedSerials = [
  [],
  [0x00, 0x00],
  [0x00, 0x7f],
  [0x00, 0x00, 0x80],
  [0xff, 0x80],
  [0xff, 0xff],
] as const;
const minimalSerials = [
  [[0x00], "00"],
  [[0x7f], "7f"],
  [[0x00, 0x80], "80"],
  [[0xff], "ff"],
  [[0xff, 0x7f], "ff7f"],
  [[0x11, 0x22, 0x33, 0x44], "11223344"],
] as const;
const serialName = derSeq(
  derSet(
    derSeq(
      der(0x06, Buffer.from([0x55, 0x04, 0x03])),
      der(0x0c, Buffer.from("Fixture")),
    ),
  ),
);

it("rejects empty and non-minimal certificate serialNumber INTEGERs", () => {
  const certificate = (serial: readonly number[]) =>
    readAsn1(
      derSeq(
        derSeq(
          der(0x02, Buffer.from(serial)),
          SHA256_ALG,
          serialName,
          derSeq(
            der(0x17, Buffer.from("250101000000Z")),
            der(0x17, Buffer.from("260101000000Z")),
          ),
          serialName,
          derSeq(SHA256_ALG, der(0x03, Buffer.from([0]))),
        ),
        SHA256_ALG,
        der(0x03, Buffer.from([0])),
      ),
    );
  for (const serial of malformedSerials)
    expect(
      () => parseCertificate(certificate(serial)),
      JSON.stringify(serial),
    ).toThrow(/TBSCertificate serialNumber INTEGER is (empty|not minimally)/u);
  for (const [serial, hex] of minimalSerials)
    expect(parseCertificate(certificate(serial)).serial_hex).toBe(hex);
});

it("rejects empty and non-minimal SignerInfo serialNumber INTEGERs", async () => {
  const payload = (serial: readonly number[]) =>
    contentInfo(
      derSeq(
        derInt(1),
        derSet(SHA256_ALG),
        derSeq(DATA_OID),
        derSet(
          derSeq(
            derInt(1),
            derSeq(serialName, der(0x02, Buffer.from(serial))),
            SHA256_ALG,
            SHA256_ALG,
            der(0x04, Buffer.from([1])),
          ),
        ),
      ),
    );
  for (const serial of malformedSerials)
    await expect(
      parse(peCertificateFixture(false, payload(serial))),
      JSON.stringify(serial),
    ).rejects.toThrow(
      /SignerInfo issuerAndSerialNumber serialNumber INTEGER is (empty|not minimally)/u,
    );
  for (const [serial, hex] of minimalSerials)
    expect(
      (await parse(peCertificateFixture(false, payload(serial)))).entries[0]
        ?.pkcs7?.signers[0]?.serial_hex,
    ).toBe(hex);
});

it("fails a truncated issuerAndSerialNumber instead of dropping the signer", async () => {
  const signer = derSeq(
    derInt(1),
    derSeq(derSeq()),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.from([1])),
  );
  const payload = contentInfo(
    derSeq(derInt(1), derSet(SHA256_ALG), derSeq(DATA_OID), derSet(signer)),
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /issuerAndSerialNumber is truncated/u,
  );
});

it("stops decoding a certificate payload at the ASN.1 node budget", async () => {
  const values = Buffer.alloc(2 * (ASN1_NODE_BUDGET + 1));
  for (let at = 0; at < values.length; at += 2) values[at] = 0x05;
  const payload = contentInfo(derSeq(derInt(1), der(0x31, values)));
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /node budget/u,
  );
});

it("reads a dual-signed, timestamped signature as deep as signed Windows binaries", async () => {
  const report = await parse(
    peCertificateFixture(true, pkcs7DualSignedTimestampedFixture()),
  );
  expect(report.entries[0]?.pkcs7?.signers).toEqual([
    expect.objectContaining({
      serial_hex: "11223344",
      unsigned_attribute_oids: ["1.3.6.1.4.1.311.2.4.1"],
    }),
  ]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    certificates: 1,
  });
  expect(report.limitations).toContain(
    "Signer unsigned attribute contents are not decoded; nested signatures and timestamp token certificates and times may be omitted.",
  );
});

it("stops decoding a certificate payload at the ASN.1 depth budget", () => {
  let nested: Buffer = Buffer.from([0x05, 0x00]);
  for (let level = 0; level <= ASN1_DEPTH_BUDGET; level += 1)
    nested = der(0x30, nested);
  expect(() => readAsn1(nested)).toThrow(
    `ASN.1 nesting exceeds ${String(ASN1_DEPTH_BUDGET)} levels.`,
  );
});

const derDepth = (bytes: Buffer, level = 0): number => {
  let deepest = level;
  let at = 0;
  while (at < bytes.length) {
    const constructed = ((bytes[at] ?? 0) & 0x20) !== 0;
    const first = bytes[at + 1] ?? 0;
    const lengthBytes = first < 0x80 ? 0 : first & 0x7f;
    const length =
      lengthBytes === 0 ? first : bytes.readUIntBE(at + 2, lengthBytes);
    const content = bytes.subarray(
      at + 2 + lengthBytes,
      at + 2 + lengthBytes + length,
    );
    if (constructed) deepest = Math.max(deepest, derDepth(content, level + 1));
    at += 2 + lengthBytes + length;
  }
  return deepest;
};

it("builds the dual-signed fixture one level past the shared reader's default", () => {
  expect(derDepth(pkcs7DualSignedTimestampedFixture())).toBe(33);
});

it("admits ASN.1 nesting at the depth budget and refuses one level more", () => {
  const nestedTo = (depth: number): Buffer => {
    let node: Buffer = Buffer.from([0x05, 0x00]);
    for (let level = 0; level < depth; level += 1) node = der(0x30, node);
    return node;
  };
  expect(derDepth(nestedTo(ASN1_DEPTH_BUDGET))).toBe(ASN1_DEPTH_BUDGET);
  expect(() => readAsn1(nestedTo(ASN1_DEPTH_BUDGET))).not.toThrow();
  let refusal: unknown;
  try {
    readAsn1(nestedTo(ASN1_DEPTH_BUDGET + 1));
  } catch (cause: unknown) {
    refusal = cause;
  }
  expect(refusal).toBeInstanceOf(PeCertificateAsn1Failure);
  expect(refusal).toMatchObject({
    exhausted: { allowance: "asn1-depth", limit: ASN1_DEPTH_BUDGET },
  });
});

it("retains overlay certificate evidence with unrelated section bytes outside the file", async () => {
  const bytes = peCertificateFixture();
  const section = 0x98 + 224;
  bytes.writeUInt32LE(512, section + 16);
  bytes.writeUInt32LE(bytes.length, section + 20);
  expect(await parse(bytes)).toMatchObject({
    coverage: { status: "complete", certificates: 1 },
    entries: [{ location: { offset: 0x200 } }],
  });
});

it("rejects headers whose section table does not fit SizeOfHeaders", async () => {
  const bytes = peWithoutCertificateTableFixture();
  bytes.writeUInt16LE(0xffff, 0x86);
  bytes.writeUInt32LE(0, 0x98 + 60);
  await expect(parse(bytes)).rejects.toThrow(ArtifactReaderFailure);
});

it("decodes OBJECT IDENTIFIER arcs without truncation", async () => {
  const algorithms = [
    [0x88, 0x37, 0x03],
    [0x69, 0x90, 0x80, 0x80, 0x80, 0x00],
    [0x2a, 0x86, 0x48],
  ].map((oid) => derSeq(der(0x06, Buffer.from(oid))));
  const signer = derSeq(
    derInt(1),
    derSeq(derSeq(), derInt(1)),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.from([1])),
  );
  const payload = contentInfo(
    derSeq(derInt(1), derSet(...algorithms), derSeq(DATA_OID), derSet(signer)),
  );
  expect(
    (await parse(peCertificateFixture(false, payload))).entries[0]?.pkcs7
      ?.digest_algorithm_oids,
  ).toEqual(["2.999.3", "2.25.4294967296", "1.2.840"]);
});

it("rejects an oversized OBJECT IDENTIFIER before growing an arc", async () => {
  const oid = Buffer.alloc(MAX_OID_BYTES + 1, 0xff);
  oid[oid.length - 1] = 0x7f;
  const payload = derSeq(der(0x06, oid), der(0xa0, derSeq(derInt(1))));
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /OBJECT IDENTIFIER exceeds/u,
  );
  const arc = Buffer.alloc(MAX_OID_ARC_BYTES + 1, 0x80);
  arc[0] = 0x81;
  arc[arc.length - 1] = 0x00;
  const arcOid = derSeq(
    der(0x06, Buffer.concat([Buffer.from([0x2a]), arc])),
    der(0xa0, derSeq(derInt(1))),
  );
  await expect(parse(peCertificateFixture(false, arcOid))).rejects.toThrow(
    /arc exceeds/u,
  );
});

const cn = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
const directoryName = (value: Buffer) => derSeq(derSet(derSeq(cn, value)));
const spki = derSeq(SHA256_ALG, der(0x03, Buffer.from([0])));
const validity = derSeq(
  der(0x17, Buffer.from("250101000000Z")),
  der(0x17, Buffer.from("260101000000Z")),
);
const namedCertificate = (issuer: Buffer, subject: Buffer) =>
  derSeq(
    derSeq(derInt(1), SHA256_ALG, issuer, validity, subject, spki),
    SHA256_ALG,
    der(0x03, Buffer.from([0])),
  );

it.each(
  (["issuer", "subject", "signerIssuer"] as const).flatMap((target) =>
    (["extra-field", "empty-rdn"] as const).map((kind) => ({ target, kind })),
  ),
)("rejects a $kind in the $target name", async ({ target, kind }) => {
  const malformed =
    kind === "empty-rdn"
      ? derSeq(derSet())
      : derSeq(
          derSet(
            derSeq(cn, der(0x0c, Buffer.from("A")), der(0x05, Buffer.alloc(0))),
          ),
        );
  const payload = pkcs7SignedDataFixture(
    undefined,
    undefined,
    undefined,
    undefined,
    { [target]: malformed },
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /Name RDN|AttributeTypeAndValue/u,
  );
});

it.each([true, false])(
  "preserves RDN boundaries (one set: %s)",
  async (oneSet) => {
    const commonName = derSeq(cn, der(0x0c, Buffer.from("A")));
    const organization = derSeq(
      Buffer.from([0x06, 0x03, 0x55, 0x04, 0x0a]),
      der(0x0c, Buffer.from("B")),
    );
    const name = oneSet
      ? derSeq(derSet(commonName, organization))
      : derSeq(derSet(commonName), derSet(organization));
    const payload = pkcs7SignedDataFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      { issuer: name, subject: name, signerIssuer: name },
    );
    const pkcs7 = (await parse(peCertificateFixture(true, payload))).entries[0]
      ?.pkcs7;
    for (const decoded of [
      pkcs7?.certificates[0]?.issuer,
      pkcs7?.certificates[0]?.subject,
      pkcs7?.signers[0]?.issuer,
    ]) {
      expect(decoded?.attributes).toMatchObject([
        { value: "A", rdn_index: 0 },
        { value: "B", rdn_index: oneSet ? 0 : 1 },
      ]);
      expect(decoded?.text).toBe(
        oneSet
          ? "commonName=A+organizationName=B"
          : "commonName=A, organizationName=B",
      );
    }
  },
);

it("distinguishes an empty RDNSequence from an empty RDN", () => {
  const certificate = readAsn1(
    namedCertificate(directoryName(der(0x0c, Buffer.from("Issuer"))), derSeq()),
  );
  const { subject } = parseCertificate(certificate);
  expect(subject.text).toBe("");
  expect(subject.attributes).toEqual([]);
});

it.each(["signature", "public-key", "issuer-id", "subject-id"] as const)(
  "validates BIT STRING padding for %s at the shared certificate boundary",
  (field) => {
    const name = directoryName(der(0x0c, Buffer.from("Fixture")));
    const certificate = (content: number[]) =>
      readAsn1(
        derSeq(
          derSeq(
            der(0xa0, derInt(2)),
            derInt(1),
            SHA256_ALG,
            name,
            validity,
            name,
            field === "public-key"
              ? derSeq(SHA256_ALG, der(0x03, Buffer.from(content)))
              : spki,
            ...(field === "issuer-id" ? [der(0x81, Buffer.from(content))] : []),
            ...(field === "subject-id"
              ? [der(0x82, Buffer.from(content))]
              : []),
          ),
          SHA256_ALG,
          der(0x03, Buffer.from(field === "signature" ? content : [0])),
        ),
      );
    for (const invalid of [[1], [7], [1, 1], [7, 0x81]])
      expect(() => parseCertificate(certificate(invalid))).toThrow(
        PeCertificateAsn1Failure,
      );
    for (const valid of [[0], [0, 0xff], [1, 0xfe], [7, 0x80]])
      expect(parseCertificate(certificate(valid)).subject.text).toBe(
        "commonName=Fixture",
      );
  },
);

it("rejects a certificate missing subjectPublicKeyInfo or signatureValue", async () => {
  const issuer = directoryName(der(0x0c, Buffer.from("A")));
  const subject = directoryName(der(0x0c, Buffer.from("B")));
  const tbs = (withSpki: boolean) =>
    derSeq(
      derInt(1),
      SHA256_ALG,
      issuer,
      validity,
      subject,
      ...(withSpki ? [spki] : []),
    );
  expect(() =>
    parseCertificate(
      readAsn1(derSeq(tbs(false), SHA256_ALG, der(0x03, Buffer.from([0, 1])))),
    ),
  ).toThrow(/subjectPublicKeyInfo/u);
  expect(() =>
    parseCertificate(readAsn1(derSeq(tbs(true), SHA256_ALG))),
  ).toThrow(/signatureValue/u);
  const signer = derSeq(
    derInt(1),
    derSeq(derSeq(), derInt(1)),
    SHA256_ALG,
    SHA256_ALG,
    der(0x04, Buffer.from([1])),
  );
  const payload = contentInfo(
    derSeq(
      derInt(1),
      derSet(SHA256_ALG),
      derSeq(DATA_OID),
      der(0xa0, derSeq(tbs(false), SHA256_ALG)),
      derSet(signer),
    ),
  );
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    /signatureValue/u,
  );
  expect(() =>
    parseCertificate(
      readAsn1(
        derSeq(
          derSeq(
            derInt(1),
            SHA256_ALG,
            issuer,
            validity,
            subject,
            spki,
            der(0x04, Buffer.from([1])),
          ),
          SHA256_ALG,
          der(0x03, Buffer.from([0])),
        ),
      ),
    ),
  ).toThrow(/trailing fields/u);
});

it("accepts only RFC 5280 certificate versions and the fields each allows", () => {
  const name = directoryName(der(0x0c, Buffer.from("Fixture")));
  const version = (value: number) => der(0xa0, derInt(value));
  const uniqueId = der(0x81, Buffer.from([0]));
  const extensions = der(0xa3, derSeq());
  const certificate = (head: Buffer[], tail: Buffer[]) =>
    readAsn1(
      derSeq(
        derSeq(
          ...head,
          derInt(1),
          SHA256_ALG,
          name,
          validity,
          name,
          spki,
          ...tail,
        ),
        SHA256_ALG,
        der(0x03, Buffer.from([0])),
      ),
    );
  for (const [head, tail, message] of [
    [[version(3)], [], /version is not v1, v2 or v3/u],
    [[version(0xff)], [], /version is not v1, v2 or v3/u],
    [[], [uniqueId], /issuerUniqueID requires version 2 or 3/u],
    [[], [extensions], /extensions require version 3/u],
    [[version(1)], [extensions], /extensions require version 3/u],
  ] as const)
    expect(() => parseCertificate(certificate([...head], [...tail]))).toThrow(
      message,
    );
  for (const [head, tail] of [
    [[], []],
    [[version(1)], [uniqueId]],
    [[version(2)], [uniqueId, extensions]],
  ] as const)
    expect(
      parseCertificate(certificate([...head], [...tail])).subject.text,
    ).toBe("commonName=Fixture");
});

it("rejects a UTF8String name that is not valid UTF-8", () => {
  const certificate = readAsn1(
    namedCertificate(
      directoryName(der(0x0c, Buffer.from([0x80]))),
      directoryName(der(0x0c, Buffer.from("A"))),
    ),
  );
  expect(() => parseCertificate(certificate)).toThrow(/not valid UTF-8/u);
  expect(
    parseCertificate(
      readAsn1(
        namedCertificate(
          directoryName(der(0x0c, Buffer.from([0xc3, 0xa9]))),
          directoryName(der(0x0c, Buffer.from("A"))),
        ),
      ),
    ).issuer.text,
  ).toBe("commonName=é");
});

it("accepts only RFC 5280 UTC validity instants", () => {
  const name = directoryName(der(0x0c, Buffer.from("Fixture")));
  const certificate = (notBefore: Buffer) =>
    readAsn1(
      derSeq(
        derSeq(
          derInt(1),
          SHA256_ALG,
          name,
          derSeq(notBefore, der(0x17, Buffer.from("260101000000Z"))),
          name,
          spki,
        ),
        SHA256_ALG,
        der(0x03, Buffer.from([0])),
      ),
    );
  for (const [tag, content] of [
    [0x17, Buffer.from([0xff, 0xfe])],
    [0x17, Buffer.from("2501010000Z")],
    [0x17, Buffer.from("250101000000+0800")],
    [0x17, Buffer.from("250229000000Z")],
    [0x18, Buffer.from("20250101000000.5Z")],
    [0x18, Buffer.from("20250101240000Z")],
  ] as const)
    expect(() => parseCertificate(certificate(der(tag, content)))).toThrow(
      PeCertificateAsn1Failure,
    );
  for (const [tag, time] of [
    [0x17, "000229235959Z"],
    [0x17, "240229000000Z"],
    [0x18, "20500101000000Z"],
  ] as const)
    expect(
      parseCertificate(certificate(der(tag, Buffer.from(time)))).not_before,
    ).toBe(time);
});

it.each([
  ["GeneralString", 0x1b, Buffer.from("name")],
  ["OCTET STRING", 0x04, Buffer.from("name")],
] as const)(
  "rejects unsupported %s certificate names",
  (_encoding, tag, bytes) => {
    const certificate = readAsn1(
      namedCertificate(
        directoryName(der(0x0c, Buffer.from("Issuer"))),
        directoryName(der(tag, bytes)),
      ),
    );
    expect(() => parseCertificate(certificate)).toThrow(
      new PeCertificateAsn1Failure(
        `Unsupported certificate name encoding (DER tag 0x${tag.toString(16).padStart(2, "0")}).`,
        null,
        true,
      ),
    );
  },
);

it("refuses an unimplemented certificate name form as unsupported", async () => {
  const payload = pkcs7SignedDataFixture(undefined, undefined, undefined, [], {
    subject: directoryName(der(0x1b, Buffer.from("name"))),
  });
  await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
    tableFailure("unsupported", /Unsupported certificate name encoding/u),
  );
});

it("decodes BMPString names once and shares the decoded-byte budget", () => {
  const bmp = (text: string) => {
    const content = Buffer.alloc(text.length * 2);
    [...text].forEach((character, index) =>
      content.writeUInt16BE(character.charCodeAt(0), index * 2),
    );
    return der(0x1e, content);
  };
  const certificate = readAsn1(
    namedCertificate(directoryName(bmp("REA")), directoryName(bmp("Fixture"))),
  );
  expect(parseCertificate(certificate).subject.text).toBe("commonName=Fixture");
  const half = Math.floor((MAX_DECODED_NAME_BYTES - (2 + 13 * 6 * 2)) / 4) * 2;
  const within = readAsn1(
    namedCertificate(
      directoryName(der(0x1e, Buffer.alloc(half))),
      directoryName(der(0x1e, Buffer.alloc(half))),
    ),
  );
  expect(parseCertificate(within).issuer.text.startsWith("commonName=")).toBe(
    true,
  );
  const over = readAsn1(
    namedCertificate(
      directoryName(der(0x1e, Buffer.alloc(half + 4))),
      directoryName(der(0x1e, Buffer.alloc(half))),
    ),
  );
  expect(() => parseCertificate(over)).toThrow(/decoded budget/u);
  const universal = Buffer.alloc(MAX_DECODED_NAME_BYTES + 4);
  expect(() =>
    parseCertificate(
      readAsn1(
        namedCertificate(
          directoryName(der(0x1c, universal)),
          directoryName(bmp("A")),
        ),
      ),
    ),
  ).toThrow(/decoded budget/u);
});

it("decodes UniversalString names as UTF-32BE", () => {
  const universal = (text: string) => {
    const content = Buffer.alloc(text.length * 4);
    [...text].forEach((character, index) =>
      content.writeUInt32BE(character.codePointAt(0) ?? 0, index * 4),
    );
    return der(0x1c, content);
  };
  const cn = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
  const name = derSeq(derSet(derSeq(cn, universal("REA"))));
  const tbs = derSeq(derInt(1), SHA256_ALG, name, validity, name, spki);
  const certificate = readAsn1(
    derSeq(tbs, SHA256_ALG, der(0x03, Buffer.from([0]))),
  );
  expect(parseCertificate(certificate).subject.text).toBe("commonName=REA");
  const emoji = readAsn1(
    namedCertificate(
      directoryName(der(0x1c, Buffer.from([0x00, 0x01, 0xf6, 0x00]))),
      directoryName(der(0x1c, Buffer.from([0x00, 0x01, 0xf6, 0x00]))),
    ),
  );
  expect(parseCertificate(emoji).subject.text).toBe("commonName=😀");
  const odd = derSeq(derSet(derSeq(cn, der(0x1c, Buffer.from([0, 0, 0])))));
  const broken = readAsn1(
    derSeq(
      derSeq(
        derInt(1),
        SHA256_ALG,
        odd,
        derSeq(der(0x17, Buffer.from("x")), der(0x17, Buffer.from("x"))),
        odd,
        spki,
      ),
      SHA256_ALG,
      der(0x03, Buffer.from([0])),
    ),
  );
  expect(() => parseCertificate(broken)).toThrow(
    /UniversalString length is not a multiple of 4/u,
  );
});

it.each([
  { units: [0xd800] },
  { units: [0xdfff] },
  { units: [0xd800, 0xdc00] },
])(
  "rejects BMPString surrogate code units $units in certificate names",
  ({ units }) => {
    const content = Buffer.alloc(units.length * 2);
    units.forEach((unit, index) => content.writeUInt16BE(unit, index * 2));
    const certificate = readAsn1(
      namedCertificate(
        directoryName(der(0x1e, content)),
        directoryName(der(0x0c, Buffer.from("Subject"))),
      ),
    );
    expect(() => parseCertificate(certificate)).toThrow(
      PeCertificateAsn1Failure,
    );
  },
);

it("preserves valid BMPString code units on both sides of the surrogate range", () => {
  const name = directoryName(
    der(0x1e, Buffer.from([0xd7, 0xff, 0xe0, 0, 0xfe, 0xff])),
  );
  expect(
    parseCertificate(readAsn1(namedCertificate(name, name))).subject.text,
  ).toBe("commonName=\ud7ff\ue000\ufeff");
});

it.each([
  [
    "PrintableString",
    0x13,
    [
      "name@host",
      "under_score",
      "A\u0000B",
      "A\tB",
      "A\n",
      "A\r",
      "A\u007f",
      "é",
      "中",
    ],
  ],
  ["IA5String", 0x16, ["é", "中"]],
] as const)(
  "rejects characters outside the %s alphabet in certificate names",
  (_label, tag, values) => {
    for (const value of values) {
      const invalid = directoryName(der(tag, Buffer.from(value, "utf8")));
      const valid = directoryName(der(0x0c, Buffer.from(value, "utf8")));
      for (const [issuer, subject] of [
        [invalid, valid],
        [valid, invalid],
      ] as const) {
        expect(() =>
          parseCertificate(readAsn1(namedCertificate(issuer, subject))),
        ).toThrow(PeCertificateAsn1Failure);
      }
      const certificate = parseCertificate(
        readAsn1(namedCertificate(valid, valid)),
      );
      expect(certificate.issuer.attributes[0]?.value).toBe(value);
      expect(certificate.subject.attributes[0]?.value).toBe(value);
    }
  },
);

it("bounds IA5String inspection before alphabet validation and charges text once", () => {
  const ascii = Buffer.alloc(Math.floor(MAX_DECODED_NAME_BYTES / 3), 0x41);
  const within = directoryName(der(0x16, ascii));
  const certificate = parseCertificate(
    readAsn1(namedCertificate(within, within)),
  );
  expect(certificate.issuer.attributes[0]?.value).toBe(ascii.toString("ascii"));
  expect(certificate.subject.attributes[0]?.value).toBe(
    ascii.toString("ascii"),
  );
  for (const ending of [Buffer.from("A"), Buffer.from("é")]) {
    const oversized = Buffer.concat([
      Buffer.alloc(MAX_DECODED_NAME_BYTES, 0x41),
      ending,
    ]);
    const parseOversized = () =>
      parseCertificate(
        readAsn1(namedCertificate(directoryName(der(0x16, oversized)), within)),
      );
    expect(parseOversized).toThrow(
      expect.objectContaining({
        exhausted: { allowance: "decoded-text", limit: MAX_DECODED_NAME_BYTES },
      }),
    );
  }
});

it.each([
  [0x13, "AZaz09 '()+,-./:=?"],
  [0x16, "mail_box@example.test\u0000\t\u007f"],
] as const)(
  "preserves valid character boundaries for name tag %i",
  (tag, value) => {
    const name = directoryName(der(tag, Buffer.from(value, "ascii")));
    const certificate = parseCertificate(
      readAsn1(namedCertificate(name, name)),
    );
    expect(certificate.issuer.attributes[0]?.value).toBe(value);
    expect(certificate.subject.attributes[0]?.value).toBe(value);
  },
);

it("rejects a certificate whose signatureAlgorithm differs from its TBS signature", () => {
  const name = directoryName(der(0x0c, Buffer.from("Fixture")));
  const certificate = (outer: Buffer) =>
    readAsn1(
      derSeq(
        derSeq(derInt(1), SHA256_ALG, name, validity, name, spki),
        outer,
        der(0x03, Buffer.from([0])),
      ),
    );
  const sha1 = derSeq(der(0x06, Buffer.from([0x2b, 0x0e, 0x03, 0x02, 0x1a])));
  const sha256WithNull = der(
    0x30,
    Buffer.concat([SHA256_ALG.subarray(2), der(0x05, Buffer.alloc(0))]),
  );
  for (const outer of [sha1, sha256WithNull])
    expect(() => parseCertificate(certificate(outer))).toThrow(
      /signatureAlgorithm differs from the TBSCertificate signature/u,
    );
  expect(
    parseCertificate(certificate(SHA256_ALG)).signature_algorithm_oid,
  ).toBe("2.16.840.1.101.3.4.2.1");
});

it("rejects malformed and repeated certificate extensions", () => {
  const name = directoryName(der(0x0c, Buffer.from("Fixture")));
  const certificate = (...extensions: Buffer[]) =>
    readAsn1(
      derSeq(
        derSeq(
          der(0xa0, derInt(2)),
          derInt(1),
          SHA256_ALG,
          name,
          validity,
          name,
          spki,
          der(0xa3, derSeq(...extensions)),
        ),
        SHA256_ALG,
        der(0x03, Buffer.from([0])),
      ),
    );
  const ski = der(0x06, Buffer.from([0x55, 0x1d, 0x0e]));
  const skiValue = der(0x04, Buffer.from([0x04, 0x01, 0xaa]));
  const basicConstraints = der(0x06, Buffer.from([0x55, 0x1d, 0x13]));
  const basicConstraintsValue = der(0x04, Buffer.from([0x30, 0x00]));
  const critical = (...content: number[]) => der(0x01, Buffer.from(content));
  for (const extension of [
    derInt(1),
    derSeq(ski),
    derSeq(skiValue),
    derSeq(ski, derInt(1)),
    derSeq(ski, derInt(1), skiValue),
    derSeq(ski, critical(0xff, 0xff), skiValue),
    ...[0x00, 0x01, 0x7f, 0xfe].map((value) =>
      derSeq(ski, critical(value), skiValue),
    ),
    derSeq(ski, skiValue, critical(0xff)),
    derSeq(ski, skiValue, der(0x05, Buffer.alloc(0))),
  ])
    expect(() => parseCertificate(certificate(extension))).toThrow(
      /TBSCertificate extension/u,
    );
  expect(() =>
    parseCertificate(
      certificate(
        derSeq(ski, skiValue),
        derSeq(basicConstraints, basicConstraintsValue),
        derSeq(ski, skiValue),
      ),
    ),
  ).toThrow(/repeats extension 2\.5\.29\.14/u);
  expect(
    parseCertificate(
      certificate(
        derSeq(ski, skiValue),
        derSeq(basicConstraints, critical(0xff), basicConstraintsValue),
      ),
    ).subject.text,
  ).toBe("commonName=Fixture");
});

it.each([[], [0x00, 0x01], [0xff, 0xff]].map((version) => ({ version })))(
  "rejects malformed SignedData version INTEGER content $version",
  async ({ version }) => {
    const original = pkcs7SignedDataFixture();
    const signed = readAsn1(original).children[1]!.children[0]!;
    const payload = contentInfo(
      derSeq(
        der(0x02, Buffer.from(version)),
        ...signed.children
          .slice(1)
          .map((node) => original.subarray(node.start, node.end)),
      ),
    );
    await expect(parse(peCertificateFixture(false, payload))).rejects.toThrow(
      /SignedData version INTEGER/u,
    );
  },
);

it.each([
  { name: "short form", version: Buffer.from([0x02, 0x01, 0x01]) },
  { name: "BER long form", version: Buffer.from([0x02, 0x81, 0x01, 0x01]) },
])(
  "retains a valid SignedData version with $name length encoding",
  async ({ version }) => {
    const original = pkcs7SignedDataFixture();
    const signed = readAsn1(original).children[1]!.children[0]!;
    const payload = contentInfo(
      derSeq(
        version,
        ...signed.children
          .slice(1)
          .map((node) => original.subarray(node.start, node.end)),
      ),
    );
    const report = await parse(peCertificateFixture(false, payload));
    expect(report.coverage).toMatchObject({
      status: "complete",
      certificates: 1,
    });
    expect(report.entries[0]?.pkcs7?.signers[0]).toMatchObject({
      serial_hex: "11223344",
    });
  },
);

it("stops at max_entries lazily without materializing the rest of the table", async () => {
  const entry = Buffer.alloc(8);
  entry.writeUInt32LE(8, 0);
  entry.writeUInt16LE(0x0200, 4);
  entry.writeUInt16LE(0x0001, 6);
  const table = Buffer.concat([entry, entry]);
  const headerBytes = 0x200;
  const bytes = Buffer.alloc(headerBytes + table.length);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(0x80, 60);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE(0x14c, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(224, 0x94);
  bytes.writeUInt16LE(0x10b, 0x98);
  bytes.writeUInt32LE(headerBytes, 0x98 + 60);
  bytes.writeUInt32LE(16, 0x98 + 92);
  const directoryAt = 0x98 + 96 + 4 * 8;
  bytes.writeUInt32LE(headerBytes, directoryAt);
  bytes.writeUInt32LE(table.length, directoryAt + 4);
  table.copy(bytes, headerBytes);

  const limited = inspectPeCertificatesInputSchema.parse({
    path: "/artifacts/app.exe",
    max_entries: 1,
  });
  await expect(parsePeCertificateFixture(bytes, limited)).rejects.toMatchObject(
    {
      name: "ArtifactReaderFailure",
      reason: "limit",
    },
  );

  const report = await parse(bytes);
  expect(report.coverage.examined_entries).toBe(2);
  expect(report.entries).toHaveLength(2);
});

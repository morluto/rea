import { writeFile, type FileHandle } from "node:fs/promises";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { shortReadAfterStreamFileSystem } from "../../../tests/fixtures/firmwareShortReadFileSystem.js";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import { repeatedCertificateSignedData } from "../../../tests/fixtures/peCertificateAllowance.js";
import {
  indefinite,
  tlv,
  signedDataBlock,
  signerInfo,
  LEAF_CERTIFICATE,
} from "../../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import { inspectPeCertificatesInputSchema } from "../../domain/native/peCertificates.js";
import {
  AnalysisArtifactChangedError,
  AnalysisTargetFailureError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  peCertificateFixture,
  distantPeCertificateFixture,
} from "./PeCertificates.fixture.js";
import { PeCertificatesProvider } from "./PeCertificatesProvider.js";

const encapsulated = (depth: number): Buffer => {
  let content = tlv(0x04, Uint8Array.of(1));
  for (let level = 0; level < depth; level += 1)
    content = indefinite(0x24, content);
  return Buffer.from(
    signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      encapsulatedContent: content,
    }),
  );
};

const inspect = async (payload: Buffer) => {
  const path = join(
    await createTestTempDirectory("rea-pe-decoder-allowance-"),
    "inert.exe",
  );
  await writeFile(path, peCertificateFixture(false, payload));
  const provider = new PeCertificatesProvider();
  try {
    return await provider.inspect(
      inspectPeCertificatesInputSchema.parse({ path }),
    );
  } finally {
    await provider.close();
  }
};

it.each([
  {
    name: "depth",
    payload: () => encapsulated(72),
    limits: { max_asn1_depth: 64 },
    ceiling: { limit: 64, unit: "nesting levels per PKCS#7 payload" },
  },
  {
    name: "nodes",
    payload: () => repeatedCertificateSignedData(600),
    limits: { max_asn1_values: 16_384 },
    ceiling: { limit: 16_384, unit: "values per PKCS#7 payload" },
  },
  {
    name: "text",
    payload: () => repeatedCertificateSignedData(350),
    limits: { max_decoded_text_bytes: 65_536 },
    ceiling: { limit: 65_536, unit: "bytes per PKCS#7 payload" },
  },
])(
  "reports the fixed $name allowance with its own resource and recovery",
  async ({ payload, limits, ceiling }) => {
    const result = await inspect(payload());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected decoder refusal");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(result.error instanceof AnalysisResourceConstraintError))
      throw result.error;
    expect(result.error.reportedLimits).toEqual(limits);
    expect(result.error.retryable).toBe(false);
    expect(result.error.fixedAllowance).toMatchObject({
      kind: "parser",
      ...ceiling,
    });
  },
);

it("accepts shallower valid BER and refuses malformed BER as a malformed target", async () => {
  expect((await inspect(encapsulated(1))).ok).toBe(true);
  const malformed = await inspect(Buffer.from([0x30, 0x03, 0x05]));
  expect(malformed.ok).toBe(false);
  if (malformed.ok) throw new Error("Expected malformed target refusal");
  expect(malformed.error).toBeInstanceOf(AnalysisTargetFailureError);
  expect(malformed.error).toMatchObject({
    failure: { kind: "malformed", format: "pe-certificate-table" },
  });
});

it.each([
  {
    name: "bytes",
    content: Buffer.from([0x2a, ...Array<number>(256).fill(0)]),
    limits: { max_oid_bytes: 256 },
    ceiling: { limit: 256, unit: "bytes per OID" },
  },
  {
    name: "arc bytes",
    content: Buffer.from([0x2a, 0x81, ...Array<number>(31).fill(0x80), 0]),
    limits: { max_oid_arc_bytes: 32 },
    ceiling: { limit: 32, unit: "bytes per base-128 arc" },
  },
])(
  "preserves the canonical OID $name allowance in a valid CMS algorithm",
  async ({ content, limits, ceiling }) => {
    const algorithm = tlv(0x06, content);
    const result = await inspect(
      Buffer.from(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [
            signerInfo({
              names: LEAF_CERTIFICATE,
              digestAlgorithmOid: algorithm,
            }),
          ],
          digestAlgorithmOid: algorithm,
        }),
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected OID allowance refusal");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(result.error instanceof AnalysisResourceConstraintError))
      throw result.error;
    expect(result.error.reportedLimits).toEqual(limits);
    expect(result.error.retryable).toBe(false);
    expect(result.error.fixedAllowance?.name).toContain("OBJECT IDENTIFIER");
    expect(result.error.fixedAllowance).toMatchObject(ceiling);
  },
);

it("retains the file identity when any PE header or certificate read ends early", async () => {
  const { bytes, peAt, headersEnd, tableAt, table } =
    distantPeCertificateFixture();
  const path = await createTestTempFile(
    "rea-pe-cert-short-read-",
    "distant.exe",
    bytes,
  );
  const input = inspectPeCertificatesInputSchema.parse({ path });
  const expectedSha256 = sha256Hex(bytes);
  const inspectAt = async (
    shouldStop: (offset: number, length: number) => boolean,
  ) => {
    const source = shortReadAfterStreamFileSystem(shouldStop);
    const handles: FileHandle[] = [];
    const provider = new PeCertificatesProvider({
      fileSystem: {
        ...source,
        open: async (...args) => {
          const file = await source.open(...args);
          handles.push(file);
          return file;
        },
      },
    });
    try {
      return await provider.inspect(input);
    } finally {
      await provider.close();
      expect(handles.map((file) => file.fd)).toEqual([-1]);
    }
  };
  const reads: { offset: number; length: number }[] = [];
  const complete = await inspectAt((offset, length) => {
    reads.push({ offset, length });
    return false;
  });
  expect(complete).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "complete", examined_entries: 1, certificates: 1 },
    },
  });
  expect(
    reads.some(({ offset }) => offset >= peAt && offset < headersEnd),
  ).toBe(true);
  expect(reads.at(-1)).toEqual({ offset: tableAt, length: table.length });
  for (const [index] of reads.entries()) {
    let next = 0;
    const result = await inspectAt(() => next++ === index);
    expect(result.ok).toBe(false);
    if (result.ok) continue;
    expect(next).toBe(index + 1);
    expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path,
      sha256: expectedSha256,
      bytes: bytes.length,
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "artifact_changed",
      details: {
        operation: "inspect_pe_certificates",
        path,
        boundary: "stable-artifact-read",
        integrity_check: "read-coverage",
      },
    });
  }
});

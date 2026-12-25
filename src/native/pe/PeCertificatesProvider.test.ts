import { createHash } from "node:crypto";
import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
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
import type { StableArtifactFileSystem } from "../../resources/index.js";
import { peCertificateFixture } from "./PeCertificates.fixture.js";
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

it("rejects post-acquisition short reads across distant PE headers and certificate tables with read-coverage and cleanup", async () => {
  const fixture = peCertificateFixture(true);
  const peAt = 0x4000;
  const headersEnd = peAt + 0x180;
  const tableAt = 0x8000;
  const table = fixture.subarray(0x200);
  const bytes = Buffer.alloc(tableAt + table.length);
  fixture.copy(bytes, 0, 0, 0x80);
  fixture.copy(bytes, peAt, 0x80, 0x200);
  table.copy(bytes, tableAt);
  bytes.writeUInt32LE(peAt, 60);
  bytes.writeUInt32LE(headersEnd, peAt + 24 + 60);
  bytes.writeUInt32LE(tableAt, peAt + 24 + 112 + 4 * 8);

  const path = join(
    await createTestTempDirectory("rea-pe-cert-short-read-"),
    "distant-signed.exe",
  );
  await writeFile(path, bytes);
  const expectedSha256 = createHash("sha256").update(bytes).digest("hex");

  const makeFileSystem = (
    targetIndex?: number,
    recorded?: Array<{ readonly offset: number; readonly length: number }>,
  ): {
    readonly fileSystem: StableArtifactFileSystem;
    readonly counts: { opened: number; closed: number };
  } => {
    const counts = { opened: 0, closed: 0 };
    const fileSystem: StableArtifactFileSystem = {
      lstat: (target) => lstat(target, { bigint: true }),
      realpath,
      open: async (target, flags, mode) => {
        const handle = await open(target, flags, mode);
        counts.opened += 1;
        const originalRead = handle.read.bind(handle);
        const originalClose = handle.close.bind(handle);
        let streamed = false;
        let postIndex = 0;
        handle.read = (async (
          buffer: Buffer,
          bufOffset?: number | null,
          length?: number | null,
          position?: number | bigint | null,
        ) => {
          const requested = length ?? buffer.length;
          const res = await originalRead(
            buffer,
            bufOffset ?? 0,
            requested,
            position ?? null,
          );
          if (res.bytesRead === 0) {
            streamed = true;
          } else if (streamed && typeof position === "number") {
            const current = postIndex++;
            recorded?.push({ offset: position, length: res.bytesRead });
            if (current === targetIndex) {
              return { bytesRead: 0, buffer };
            }
          }
          return res;
        }) as typeof handle.read;
        handle.close = (async () => {
          try {
            return await originalClose();
          } finally {
            counts.closed += 1;
          }
        }) as typeof handle.close;
        return handle;
      },
    };
    return { fileSystem, counts };
  };

  const baselineReads: Array<{
    readonly offset: number;
    readonly length: number;
  }> = [];
  const baselineFs = makeFileSystem(undefined, baselineReads);
  const baselineProvider = new PeCertificatesProvider({
    fileSystem: baselineFs.fileSystem,
  });
  try {
    const okResult = await baselineProvider.inspect(
      inspectPeCertificatesInputSchema.parse({ path }),
    );
    expect(okResult.ok, okResult.ok ? "" : okResult.error.message).toBe(true);
    if (okResult.ok) {
      expect(okResult.value.entries).toHaveLength(1);
      expect(okResult.value.coverage).toEqual({
        status: "complete",
        examined_entries: 1,
        certificates: 1,
      });
    }
  } finally {
    await baselineProvider.close();
  }
  expect(baselineFs.counts.closed).toBe(baselineFs.counts.opened);
  const headerReadIndex = baselineReads.findIndex(
    (r) => r.offset >= peAt && r.offset < headersEnd,
  );
  const tableReadIndex = baselineReads.findIndex(
    (r) => r.offset === tableAt && r.length === table.length,
  );
  expect(headerReadIndex).toBeGreaterThanOrEqual(0);
  expect(tableReadIndex).toBeGreaterThan(headerReadIndex);

  for (let idx = 0; idx < baselineReads.length; idx += 1) {
    const fsHarness = makeFileSystem(idx);
    const shortProvider = new PeCertificatesProvider({
      fileSystem: fsHarness.fileSystem,
    });
    try {
      const result = await shortProvider.inspect(
        inspectPeCertificatesInputSchema.parse({ path }),
      );
      expect(result.ok, `expected read-coverage failure at read ${idx}`).toBe(
        false,
      );
      if (result.ok) continue;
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
    } finally {
      await shortProvider.close();
    }
    expect(fsHarness.counts.closed).toBe(fsHarness.counts.opened);
  }
});

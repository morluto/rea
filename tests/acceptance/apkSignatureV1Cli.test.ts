import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../fixtures/canonicalOutputSchema.js";
import { parseZipTailFromReader } from "../../src/domain/apkSignature/apkSigningBlock.js";
import { centralDirectoryV1SignatureEntries } from "../../src/domain/apkSignature/apkV1Signature.js";
import { apkSignatureResultSchema } from "../../src/domain/apkSignature/apkSignatureReport.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, onTestFinished } from "vitest";
import { closeVerifierResources } from "../../scripts/lib/verifier-cleanup.mjs";

import { AnalysisProviderRegistry } from "../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../src/application/binary/BinarySessionComposition.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createServer } from "../../src/server/createServer.js";
import {
  APK_SIGNATURE_V2_ID,
  LEAF_CERTIFICATE,
  LEAF_SHA256,
  LEAF_SUBJECT,
  OID_ECDSA_SHA256,
  OID_SHA256,
  OPENSSL_BLOCK_ISSUER_SERIAL,
  ROOT_CERTIFICATE,
  ROOT_SHA256,
  v2SchemeValue,
  withSigningBlock,
  zipEntryOffsets,
  zipWith,
} from "../fixtures/apkSignature/v1SignatureBlock.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestMcp } from "../support/mcp/mcpFixture.js";
import { bufferByteSource } from "../../src/domain/byteSource.js";

const completeEvidence = (value: unknown) => {
  const evidence = toolContract("inspect_apk_signature").outputSchema.parse(
    value,
  );
  return {
    ...evidence,
    normalized_result: apkSignatureResultSchema.parse(
      evidence.normalized_result,
    ),
  };
};

const connectSignerMcp = async () => {
  const session = composeBinarySession(new AnalysisProviderRegistry([]));
  const mcp = createTestMcp();
  onTestFinished(() =>
    closeVerifierResources([
      () => mcp.close(),
      async () => {
        const result = await session.close();
        if (!result.ok) throw result.error;
      },
    ]),
  );
  return await mcp.connect(createServer({ kind: "session", session }), {
    name: "apk-v1-signer-parity",
    version: "1",
  });
};

const expectV1Only = (
  report: ReturnType<typeof completeEvidence>["normalized_result"],
) => {
  expect(report.schemes.v1.present).toBe(true);
  expect(report.posture).toMatchObject({
    v1_only: true,
    strongest_scheme: "v1",
    v1_signers_match_block_signers: null,
  });
  expect(report.schemes.v1.signers).toMatchObject([
    {
      signature_file: "META-INF/CERT.SF",
      block_file: "META-INF/CERT.EC",
      certificate: {
        sha256_fingerprint: LEAF_SHA256,
        subject: LEAF_SUBJECT,
        public_key_algorithm: "ec",
      },
      certificates: [
        { sha256_fingerprint: LEAF_SHA256, subject: LEAF_SUBJECT },
        { sha256_fingerprint: ROOT_SHA256 },
      ],
      signer_infos: [
        {
          identified_by: "issuer-and-serial",
          certificate_sha256: LEAF_SHA256,
          digest_algorithm_oid: OID_SHA256,
          signature_algorithm_oid: OID_ECDSA_SHA256,
        },
      ],
      decode_error: null,
    },
  ]);
};

cliTest(
  "publishes a complete v1 identity across adapters and a deflated v1 mismatch through CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apk-v1-signer-");
    const archive = (stored: boolean) =>
      zipWith([
        { name: "classes.dex", data: "dex" },
        { name: "META-INF/MANIFEST.MF", data: "Manifest-Version: 1.0" },
        { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
        { name: "META-INF/CERT.EC", data: OPENSSL_BLOCK_ISSUER_SERIAL, stored },
      ]);
    const v1Only = join(root, "v1-stored.apk");
    const mixed = join(root, "v1-v2-mismatch.apk");
    await writeFile(v1Only, await archive(true));
    await writeFile(
      mixed,
      withSigningBlock(await archive(false), [
        { id: APK_SIGNATURE_V2_ID, value: v2SchemeValue(ROOT_CERTIFICATE) },
      ]),
    );

    const viaCli = async (path: string) => {
      const result = await cli.run({
        arguments: ["inspect-apk-signature", path, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      return completeEvidence(result.json);
    };
    const cliV1 = await viaCli(v1Only);
    expectV1Only(cliV1.normalized_result);
    expect(cliV1.limitations.join(" ")).toContain("NOT verified");

    const cliMixed = await viaCli(mixed);
    expect(cliMixed.normalized_result.schemes.v1.signers).toMatchObject([
      { certificate: { sha256_fingerprint: LEAF_SHA256 }, decode_error: null },
    ]);
    expect(cliMixed.normalized_result.schemes.v2.signers).toMatchObject([
      { certificate: { sha256_fingerprint: ROOT_SHA256 } },
    ]);
    expect(cliMixed.normalized_result.posture).toMatchObject({
      v1_only: false,
      v1_signers_match_block_signers: false,
    });

    const client = await connectSignerMcp();
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === "inspect_apk_signature",
    );
    if (tool === undefined)
      throw new Error("inspect_apk_signature must be advertised");
    const outputSchema = canonicalOutputSchema(tool.name);
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const reply = await client.callTool(
      { name: tool.name, arguments: { path: v1Only, detail: "complete" } },
      { toolDefinition: withCanonicalOutputSchema(tool) },
    );
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(
      ajv.validate(outputSchema, reply.structuredContent),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    const evidence = parseEvidence(reply.structuredContent);
    expect(evidence.normalized_result).toEqual(cliV1.normalized_result);
    expect(evidence.evidence_id).toBe(cliV1.evidence_id);
  },
);

cliTest(
  "explains an unreadable v1 signer comparison through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apk-v1-unknown-");
    const path = join(root, "unreadable-v1.apk");
    await writeFile(
      path,
      withSigningBlock(
        await zipWith([
          { name: "META-INF/CERT.SF", data: "Signature-Version: 1.0" },
          { name: "META-INF/CERT.RSA", data: "not pkcs7" },
        ]),
        [{ id: APK_SIGNATURE_V2_ID, value: v2SchemeValue(LEAF_CERTIFICATE) }],
      ),
    );
    const run = await cli.run({
      arguments: ["inspect-apk-signature", path, "--json"],
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const mcp = await call("inspect_apk_signature", {
      path,
      detail: "complete",
    });
    expect(mcp.isError).not.toBe(true);
    for (const evidence of [
      completeEvidence(run.json),
      completeEvidence(mcp.structuredContent),
    ]) {
      expect(
        evidence.normalized_result.posture.v1_signers_match_block_signers,
      ).toBeNull();
      expect(
        evidence.normalized_result.schemes.v1.signers[0]?.decode_error,
      ).toContain("malformed PKCS#7");
      const comparisonLimitation = evidence.limitations.find((limitation) =>
        limitation.includes("v1_signers_match_block_signers"),
      );
      expect(comparisonLimitation).toContain("v1 signer identit");
      expect(comparisonLimitation).toContain("unknown");
    }
  },
);

cliTest(
  "preserves framing precedence at the APK v1 entry limit across CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apk-v1-entry-limit-");
    const entries = Array.from({ length: 4097 }, (_, index) => ({
      name: `META-INF/F${String(index)}.SF`,
      data: "",
      stored: true,
    }));
    const bytes = await zipWith(entries, { dataDescriptor: false });
    const reader = bufferByteSource(bytes, 4);
    const tail = await parseZipTailFromReader(reader);
    if (!tail.ok) throw new Error("Expected a framed ZIP tail");
    const { centralDirectoryOffset, centralDirectorySize, totalEntries } =
      tail.value.tail;
    const parsed = centralDirectoryV1SignatureEntries(
      bytes,
      centralDirectoryOffset,
      centralDirectorySize,
      totalEntries,
    );
    if (parsed.ok || parsed.error.kind !== "limit")
      throw new Error("Expected a v1 central-directory limit");
    const parserReason = parsed.error.failure.detail;
    const malformed = Buffer.from(bytes);
    const { central } = zipEntryOffsets(bytes, "META-INF/F4096.SF");
    malformed.writeUInt16LE(0xffff, central + 28);

    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const [name, selected, expected] of [
      [
        "framed",
        bytes,
        {
          code: "resource_constraint",
          retryable: false,
          details: {
            resource: "capacity",
            reason: parserReason,
            reported_limits: { max_v1_signature_entries: 4096 },
            limit: {
              control_kind: "parameter",
              parameter: "max_v1_signature_entries",
              effective_value: 4096,
              unit: "count",
              minimum: 1,
              maximum: 65_536,
              default_value: 4096,
              applies_at: "next_call",
            },
          },
        },
      ],
      [
        "malformed",
        malformed,
        {
          code: "unsupported_target",
          details: {
            failure_kind: "malformed",
            reason: expect.stringContaining(
              "central-directory file name runs past the directory",
            ),
          },
        },
      ],
    ] as const) {
      const path = join(root, `${name}.apk`);
      await writeFile(path, selected);
      const reply = await cli.run({
        arguments: ["inspect-apk-signature", path, "--json"],
      });
      expect(reply.exitCode, reply.stderr).toBe(1);
      expect(analysisErrorProjectionSchema.parse(reply.json)).toMatchObject(
        expected,
      );
      expect(
        parseMcpToolError(await call("inspect_apk_signature", { path })).error,
      ).toMatchObject(expected);
      if (name === "framed") {
        const raisedCli = await cli.run({
          arguments: [
            "inspect-apk-signature",
            path,
            "--max-v1-signature-entries",
            "4097",
            "--json",
          ],
        });
        expect(raisedCli.exitCode, raisedCli.stderr).toBe(0);
        const raisedMcp = await call("inspect_apk_signature", {
          path,
          max_v1_signature_entries: 4097,
        });
        expect(raisedMcp.isError, JSON.stringify(raisedMcp.content)).not.toBe(
          true,
        );
      }
    }
  },
);

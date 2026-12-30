import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  peCertificateFixture,
  peWithoutCertificateTableFixture,
  pkcs7SignedDataFixture,
  pkcs7SignedDataIndefiniteEnvelopeFixture,
} from "../../src/native/pe/PeCertificates.fixture.js";
import { repeatedCertificateSignedData } from "../fixtures/peCertificateAllowance.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest.for(["certificateSignature", "digest"] as const)(
  "rejects extra %s algorithm fields through CLI and MCP",
  async (target, { cli }) => {
    const root = await createTestTempDirectory("rea-pe-algorithm-fields-");
    const path = join(root, "malformed.exe");
    const malformed = Buffer.from([0x30, 8, 0x06, 2, 0x2a, 3, 5, 0, 5, 0]);
    const payload = pkcs7SignedDataFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      { [target]: malformed },
    );
    const bytes = peCertificateFixture(false, payload);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });
    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      details: {
        operation: "inspect_pe_certificates",
        path,
        failure_kind: "malformed",
        format: "pe-certificate-table",
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    });
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_certificates", { path });
    expectAdapterErrorParity(
      parseMcpToolError(response).error,
      result.json,
      "inspect_pe_certificates",
    );
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
  (item) => item.name === "inspect_pe_certificates",
);
if (contract === undefined)
  throw new Error("Missing inspect_pe_certificates contract");

cliTest(
  "checks the next PE certificate frame before the entry limit and recovers through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-cert-limit-framing-");
    const path = join(root, "table.exe");
    const single = peCertificateFixture(false, Buffer.from([0x61]), 0x0001);
    const table = single.subarray(0x200);
    const tableSizeAt = 0x98 + 96 + 4 * 8 + 4;
    const valid = Buffer.concat([single, table]);
    valid.writeUInt32LE(table.length * 2, tableSizeAt);
    const badLength = Buffer.from(valid);
    badLength.writeUInt32LE(table.length + 1, single.length);
    const badAlignment = Buffer.from(valid.subarray(0, valid.length - 1));
    badAlignment.writeUInt32LE(table.length * 2 - 1, tableSizeAt);
    const call = await cli.sharedMcpCall!();
    for (const { bytes, message, kind } of [
      { bytes: valid },
      { bytes: badLength, message: "dwLength exceeds", kind: "malformed" },
      {
        bytes: badAlignment,
        message: "alignment padding is truncated",
        kind: "truncated",
      },
    ]) {
      const expectedError =
        message === undefined
          ? {
              code: "resource_constraint",
              details: {
                resource: "capacity",
                reported_limits: { max_entries: 1 },
                limit: {
                  control_kind: "parameter",
                  parameter: "max_entries",
                  effective_value: 1,
                  default_value: 8,
                  minimum: 1,
                  maximum: 64,
                  unit: "count",
                  applies_at: "next_call",
                },
              },
            }
          : {
              code: "unsupported_target",
              details: {
                failure_kind: kind,
                format: "pe-certificate-table",
                reason: expect.stringContaining(message),
              },
            };
      await writeFile(path, bytes);
      const inspected = await cli.run({
        arguments: [
          "inspect-pe-certificates",
          path,
          "--max-entries",
          "1",
          "--json",
        ],
      });
      expect(inspected.exitCode, inspected.stdout).toBe(1);
      expect.soft(inspected.json).toMatchObject(expectedError);
      const rejected = await call("inspect_pe_certificates", {
        path,
        max_entries: 1,
      });
      expect(rejected.isError, JSON.stringify(rejected)).toBe(true);
      expect
        .soft(parseMcpToolError(rejected).error)
        .toMatchObject(expectedError);
    }

    await writeFile(path, valid);
    const recovered = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    const response = await call("inspect_pe_certificates", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    for (const value of [recovered.json, response.structuredContent])
      expect(
        contract.outputSchema.parse(value).normalized_result,
      ).toMatchObject({
        artifact: {
          sha256: createHash("sha256").update(valid).digest("hex"),
        },
        coverage: { status: "complete", examined_entries: 2 },
      });
  },
);

cliTest(
  "refuses an empty certificate RDN through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-name-structure-");
    const path = join(root, "malformed.exe");
    const payload = pkcs7SignedDataFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      {
        subject: Buffer.from([0x30, 0x02, 0x31, 0]),
      },
    );
    const bytes = peCertificateFixture(false, payload);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });
    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_pe_certificates",
        failure_kind: "malformed",
        format: "pe-certificate-table",
        reason: expect.stringContaining("Name RDN"),
      },
    });
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_certificates", { path });
    const mcpError = parseMcpToolError(response).error;
    expect(mcpError.remediation.action).toContain("inspect_pe_certificates");
    expectAdapterErrorParity(mcpError, result.json, "inspect_pe_certificates");
    expect(response.structuredContent).toBeUndefined();
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "reports PKCS#7 signer identity and BER lengths through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-cert-cli-");
    const path = join(root, "signed.exe");
    const payload = pkcs7SignedDataIndefiniteEnvelopeFixture();
    const bytes = peCertificateFixture(false, payload);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_certificates", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = contract.outputSchema.parse(result.json);
    const mcp = contract.outputSchema.parse(response.structuredContent);
    const report = evidence.normalized_result;
    expect(evidence.caller_input_path).toBe(path);
    expect(mcp.evidence_id).toBe(evidence.evidence_id);
    expect(mcp.normalized_result).toEqual(report);
    expect(report.artifact).toEqual({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const entry = report.entries[0];
    expect(entry?.payload).toMatchObject({
      bytes: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
    const pkcs7 = entry?.pkcs7;
    expect(pkcs7?.certificates[0]?.serial_hex).toBe("11223344");
    expect(pkcs7?.certificates[0]?.location.bytes).toBeGreaterThan(0);
    for (const name of [
      pkcs7?.certificates[0]?.issuer,
      pkcs7?.certificates[0]?.subject,
      pkcs7?.signers[0]?.issuer,
    ])
      expect(name?.attributes.map(({ rdn_index }) => rdn_index)).toEqual([
        0, 1,
      ]);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "resolves a relative PE path against the working directory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-cert-cli-rel-");
    const path = join(root, "unsigned.exe");
    const bytes = peWithoutCertificateTableFixture();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-certificates", "unsigned.exe", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    expect(evidence).toMatchObject({
      confidence: "observed",
      subject: {
        local_path: path,
        identity: { format: "pe", architecture: "x86" },
      },
      normalized_result: {
        artifact: {
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
        format: "pe32",
        machine: 0x14c,
        table: null,
        entries: [],
        coverage: { status: "complete", examined_entries: 0, certificates: 0 },
        limitations: expect.arrayContaining([
          expect.stringContaining("IMAGE_DIRECTORY_ENTRY_SECURITY is absent"),
        ]),
      },
    });
  },
);

cliTest(
  "reports the fixed decoded text allowance as a resource constraint",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-cert-cli-allowance-");
    const path = join(root, "large.exe");
    await writeFile(
      path,
      peCertificateFixture(false, repeatedCertificateSignedData(350)),
    );

    const result = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });

    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "inspect_pe_certificates",
        reported_limits: { max_decoded_text_bytes: 65_536 },
        refusal: {
          kind: "fixed_ceiling",
          allowance_kind: "parser",
          limit: 65_536,
        },
      },
    });
  },
);

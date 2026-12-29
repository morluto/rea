import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { pe } from "../../src/domain/binaryTarget.fixture.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import { peCertificateFixture } from "../../src/native/pe/PeCertificates.fixture.js";
import {
  peOverlayImage,
  ZIP_LOCAL_HEADER,
} from "../../src/native/pe/PeOverlay.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";

const overlayContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_pe_overlay",
);

cliTest("reports PE overlay ranges through the CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-pe-overlay-cli-");
  const signed = peCertificateFixture();
  const signedPath = join(root, "signed.exe");
  await writeFile(signedPath, Buffer.concat([signed, ZIP_LOCAL_HEADER]));
  const signedResult = await cli.run({
    arguments: ["inspect-pe-overlay", "signed.exe", "--json"],
    cwd: root,
  });
  expect(signedResult.exitCode, signedResult.stderr).toBe(0);
  const signedReport = overlayContract.outputSchema.parse(
    signedResult.json,
  ).normalized_result;
  expect(
    signedReport.ranges.map(({ role, offset, size }) => ({
      role,
      offset,
      size,
    })),
  ).toEqual([
    {
      role: "certificate_table",
      offset: 0x200,
      size: signed.length - 0x200,
    },
    { role: "other", offset: signed.length, size: ZIP_LOCAL_HEADER.length },
  ]);

  const pastPath = join(root, "past.exe");
  await writeFile(
    pastPath,
    peOverlayImage({
      fileSize: 0x300,
      sections: [
        { name: ".text", rawOffset: 0x200, rawSize: 0x100 },
        { name: ".data", rawOffset: 0x400, rawSize: 0x100 },
      ],
    }),
  );
  const past = await cli.run({
    arguments: ["inspect-pe-overlay", pastPath, "--json"],
  });
  expect(past.exitCode).toBe(1);
  expect(past.json).toMatchObject({
    code: "unsupported_target",
    details: { operation: "inspect_pe_overlay" },
  });
  expect(JSON.stringify(past.json)).toContain("section index 1");
});

cliTest.for([
  {
    size: 1,
    failureKind: "truncated",
    reason: "WIN_CERTIFICATE header is truncated.",
  },
  {
    size: 9,
    failureKind: "malformed",
    reason: "WIN_CERTIFICATE dwLength exceeds the certificate table.",
  },
] as const)(
  "reports a $failureKind certificate directory through the CLI",
  async ({ size, failureKind, reason }, { cli }) => {
    const root = await createTestTempDirectory("rea-pe-certificate-cli-");
    const path = join(root, "archive.exe");
    await writeFile(
      path,
      peOverlayImage({
        trailing: ZIP_LOCAL_HEADER,
        security: { offset: 0x400, size },
      }),
    );
    const certificates = await cli.run({
      arguments: ["inspect-pe-certificates", path, "--json"],
    });
    expect(certificates.exitCode).toBe(1);
    expect(certificates.json).toMatchObject({
      code: "unsupported_target",
      details: {
        format: "pe-certificate-table",
        failure_kind: failureKind,
        reason,
      },
    });
  },
);

cliTest(
  "reads a PE overlay through packaged MCP and refuses oversized or relative paths",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-overlay-mcp-");
    const path = join(root, "app.exe");
    const bytes = peOverlayImage({ trailing: ZIP_LOCAL_HEADER });
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_overlay", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = overlayContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.normalized_result.ranges).toEqual([
      expect.objectContaining({
        role: "other",
        offset: 0x400,
        size: ZIP_LOCAL_HEADER.length,
        sha256: sha256Hex(ZIP_LOCAL_HEADER),
        leading_format: "zip",
      }),
    ]);
    const cliResult = await cli.run({
      arguments: ["inspect-pe-overlay", path, "--json"],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    expect(
      overlayContract.outputSchema.parse(cliResult.json).normalized_result,
    ).toEqual(evidence.normalized_result);
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);

    const tooSmall = await call("inspect_pe_overlay", {
      path,
      max_file_bytes: 64,
    });
    expect(parseMcpToolError(tooSmall).error).toMatchObject({
      code: "resource_constraint",
      details: {
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_pe_overlay",
          control: "max_file_bytes",
          effective_value: 64,
        },
      },
    });

    const bad = await call("inspect_pe_overlay", { path: "relative.exe" });
    expect(parseMcpToolError(bad).error).toMatchObject({
      code: "invalid_request",
    });
  },
);

cliTest(
  "projects a cut PE optional header through CLI and MCP",
  async ({ cli }) => {
    const offset = 64 + 24;
    const availableBytes = 200;
    const root = await createTestTempDirectory("rea-pe-short-optional-");
    const path = join(root, "short.exe");
    await writeFile(path, pe(0x8664).subarray(0, offset + availableBytes));

    const failure = {
      code: "unsupported_target",
      details: {
        format: "pe",
        failure_kind: "truncated",
        field: "pe.optional-header",
        offset,
        available_bytes: availableBytes,
        required_bytes: 240,
      },
    };
    const result = await cli.run({
      arguments: ["inspect-pe-overlay", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject(failure);
    const call = await cli.sharedMcpCall!();
    const mcp = await call("inspect_pe_overlay", { path });
    expect(parseMcpToolError(mcp).error).toMatchObject(failure);
  },
);

fileInspectionTest(
  "advertises inspect_pe_overlay over MCP",
  async ({ client }) => {
    await expectInspectionHints(client, "inspect_pe_overlay");
  },
);

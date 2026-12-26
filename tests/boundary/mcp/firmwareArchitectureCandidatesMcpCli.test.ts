import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { buildUImage } from "../../fixtures/uimage.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { createCli } from "../../../src/cli.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { firmwareArchitectureCandidatesSchema } from "../../../src/domain/firmware/firmwareArchitectureCandidates.js";
import * as censusModule from "../../../src/domain/firmware/firmwareArchitectureInstructionCensus.js";
import { FirmwareArchitectureCandidatesService } from "../../../src/application/binaryDiagnostics/FirmwareArchitectureCandidatesService.js";
import { FirmwareArchitectureCandidatesProvider } from "../../../src/firmware/architectureCandidates/FirmwareArchitectureCandidatesProvider.js";
import { silentLogger } from "../../../src/logger.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";

const createCandidatesMcpServer = (
  session: ReturnType<typeof createTestBinarySession>,
) => {
  const service = new FirmwareArchitectureCandidatesService(
    new FirmwareArchitectureCandidatesProvider(),
  );
  onTestFinished(() => service.close());
  const record = (evidence: Evidence) => session.recordEvidence(evidence);
  const lookup = (id: string) => session.evidenceById(id);
  const server = new EvidenceMcpServer(
    { name: "fw-arch-candidates-boundary", version: "1" },
    {},
    record,
    createToolResultDelivery(undefined),
  );
  registerServiceTools(
    server,
    { firmwareArchitectureCandidates: service },
    { logger: silentLogger, recordEvidence: record, evidenceById: lookup },
  );
  return server;
};

mcpTest(
  "executes inspect_firmware_architecture_candidates with CLI and advertised MCP parity",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Firmware architecture candidate scan must not start a deep provider",
      );
    });
    const client = await mcp.connect(createCandidatesMcpServer(session));
    const schemas = await advertisedMcpToolSchemas(
      client,
      "inspect_firmware_architecture_candidates",
    );

    const dir = await createTestTempDirectory("rea-fw-arch-mcp-cli-");
    const blobPath = join(dir, "kernel.uimage");
    await writeFile(
      blobPath,
      buildUImage({
        arch: 2,
        compression: 0,
        loadAddress: 0x80008000,
        entryPoint: 0x80008000,
        payload: Buffer.alloc(64, 0x00),
      }),
    );

    const mcpResponse = await client.callTool(
      {
        name: "inspect_firmware_architecture_candidates",
        arguments: { path: blobPath },
      },
      { toolDefinition: schemas.toolDefinition },
    );
    expect(mcpResponse.isError, JSON.stringify(mcpResponse)).not.toBe(true);
    const mcpEvidence = toolContract(
      "inspect_firmware_architecture_candidates",
    ).outputSchema.parse(mcpResponse.structuredContent);
    expect(mcpEvidence.parameters).toEqual({ path: blobPath });
    expect(mcpEvidence.normalized_result.status).toBe("candidates_found");
    expect(mcpEvidence.normalized_result.candidates[0]).toMatchObject({
      cpu_family: "arm",
      detector: "uimage-header",
      confidence: "derived",
    });

    let stdout = "";
    let exitCode = 0;
    await createCli({}).serve(
      ["inspect-firmware-architecture-candidates", blobPath, "--json"],
      {
        env: {},
        exit: (code) => {
          exitCode = code;
        },
        stdout: (chunk) => {
          stdout += chunk;
        },
      },
    );
    expect(exitCode).toBe(0);
    const cliEvidence = toolContract(
      "inspect_firmware_architecture_candidates",
    ).outputSchema.parse(JSON.parse(stdout));
    expect(cliEvidence.parameters).toEqual(mcpEvidence.parameters);
    expect(cliEvidence.normalized_result).toEqual(
      mcpEvidence.normalized_result,
    );

    const refused = await client.callTool(
      {
        name: "inspect_firmware_architecture_candidates",
        arguments: { path: blobPath, max_file_bytes: 32 },
      },
      { toolDefinition: schemas.toolDefinition },
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("max_file_bytes");
  },
);

it("applies --max-pointer-comparisons and says what finishes the check", async () => {
  const directory = await createTestTempDirectory("rea-fw-arch-budget-");
  const path = join(directory, "controller.bin");
  const image = Buffer.alloc(0x200);
  for (const [index, word] of [
    0x20008000, 0x08000101, 0x08000121, 0x08000121,
  ].entries())
    image.writeUInt32LE(word, index * 4);
  for (const offset of [0x100, 0x120]) image.writeUInt16LE(0xb510, offset);
  await writeFile(path, image);
  const inspect = async (comparisons: string) => {
    let stdout = "";
    await createCli({}).serve(
      [
        "inspect-firmware-architecture-candidates",
        path,
        "--max-pointer-comparisons",
        comparisons,
        "--json",
      ],
      {
        env: {},
        exit: (code) => expect(code).toBe(0),
        stdout: (chunk) => {
          stdout += chunk;
        },
      },
    );
    return toolContract(
      "inspect_firmware_architecture_candidates",
    ).outputSchema.parse(JSON.parse(stdout));
  };
  const stopped = await inspect("3");
  expect(stopped.parameters).toMatchObject({ max_pointer_comparisons: 3 });
  expect(stopped.limitations).toContainEqual(
    expect.stringContaining("Raise max_pointer_comparisons to 4"),
  );
  expect((await inspect("4")).normalized_result.coverage.status).toBe(
    "complete",
  );
});

it("returns typed resource and cancellation failures", async () => {
  const dir = await createTestTempDirectory("rea-fw-arch-lifecycle-");
  const blobPath = join(dir, "firmware.uimage");
  await writeFile(
    blobPath,
    buildUImage({
      arch: 2,
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(64, 0),
    }),
  );

  const service = new FirmwareArchitectureCandidatesService(
    new FirmwareArchitectureCandidatesProvider(),
  );
  onTestFinished(() => service.close());

  const tooSmall = await service.inspect({
    path: blobPath,
    max_file_bytes: 32,
  });
  expect(tooSmall.ok).toBe(false);
  if (tooSmall.ok) return;
  expect(tooSmall.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    limit: {
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 32,
      required_value: 128,
      applies_at: "next_call",
    },
  });

  const cancelled = await service.inspect(
    { path: blobPath },
    { signal: AbortSignal.abort("stop-scan") },
  );
  expect(cancelled.ok).toBe(false);
  if (cancelled.ok) return;
  expect(cancelled.error._tag).toBe("AnalysisCancelledError");
  expect(cancelled.error.cause).toBe("stop-scan");

  const largePath = join(dir, "large-firmware.uimage");
  await writeFile(
    largePath,
    buildUImage({
      arch: 5, // IH_ARCH_MIPS
      compression: 3,
      loadAddress: 0x80010000,
      entryPoint: 0x80010400,
      payload: Buffer.alloc(1_048_640, 0),
    }),
  );
  const midController = new AbortController();
  const realCensus = censusModule.runInstructionSignatureCensus;
  const censusSpy = vi
    .spyOn(censusModule, "runInstructionSignatureCensus")
    .mockImplementationOnce(async (bytes, limit, checkActive) => {
      return realCensus(bytes, limit, () => {
        midController.abort("stop-mid-census");
        checkActive?.();
      });
    });
  try {
    const midCancelled = await service.inspect(
      { path: largePath },
      { signal: midController.signal },
    );
    expect(midCancelled.ok).toBe(false);
    if (midCancelled.ok) return;
    expect(midCancelled.error._tag).toBe("AnalysisCancelledError");
    expect(midCancelled.error.cause).toBe("stop-mid-census");
    const obs = midCancelled.error.partialObservation;
    expect(obs).toBeDefined();
    if (obs === undefined || !("normalized_result" in obs)) {
      throw new Error("Expected Evidence partialObservation");
    }
    const parsedPartial = firmwareArchitectureCandidatesSchema.safeParse(
      obs.normalized_result,
    );
    expect(parsedPartial.success).toBe(true);
    if (!parsedPartial.success) return;
    expect(parsedPartial.data.status).toBe("candidates_found");
    expect(parsedPartial.data.coverage.status).toBe("partial");
    expect(parsedPartial.data.uimage_headers.total).toBe(1);
    expect(parsedPartial.data.candidates[0]).toMatchObject({
      cpu_family: "mips",
      detector: "uimage-header",
    });
    expect(
      parsedPartial.data.detectors.find(
        (d) => d.detector === "instruction-signature-census",
      )?.status,
    ).toBe("cancelled");
  } finally {
    censusSpy.mockRestore();
  }
});

it("retains a completed instruction census when dynamic scanning is cancelled", async () => {
  const dir = await createTestTempDirectory("rea-fw-arch-census-");
  const path = join(dir, "mips.bin");
  const bytes = Buffer.alloc(128);
  for (let index = 0; index < 6; index += 1) {
    bytes.writeUInt32BE(0x27bdffe0, index * 12);
    bytes.writeUInt32BE(0x03e00008, index * 12 + 4);
  }
  await writeFile(path, bytes);
  const service = new FirmwareArchitectureCandidatesService(
    new FirmwareArchitectureCandidatesProvider(),
  );
  onTestFinished(() => service.close());
  const controller = new AbortController();
  const census = censusModule.runInstructionSignatureCensus;
  const spy = vi
    .spyOn(censusModule, "runInstructionSignatureCensus")
    .mockImplementationOnce(async (...args) => {
      const result = await census(...args);
      controller.abort("stop-after-census");
      return result;
    });
  try {
    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisCancelledError");
    const observation = result.error.partialObservation;
    if (observation === undefined || !("normalized_result" in observation))
      throw new Error("Expected retained firmware Evidence");
    const report = firmwareArchitectureCandidatesSchema.parse(
      observation.normalized_result,
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.instruction_census.leader_profile_id).toBe("mips-be");
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        cpu_family: "mips",
        detector: "instruction-signature-census",
      }),
    );
    expect(
      report.detectors
        .filter((detector) => detector.status === "cancelled")
        .map((detector) => detector.detector),
    ).toEqual(["elf-dynamic-table"]);
  } finally {
    spy.mockRestore();
  }
});

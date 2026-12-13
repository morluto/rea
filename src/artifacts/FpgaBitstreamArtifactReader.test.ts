import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FirmwareArchitectureCandidatesService } from "../application/binaryDiagnostics/FirmwareArchitectureCandidatesService.js";
import { FirmwareArchitectureCandidatesProvider } from "../firmware/architectureCandidates/FirmwareArchitectureCandidatesProvider.js";
import { compareArtifacts } from "../domain/artifactComparison.js";
import { createEvidence } from "../domain/evidence.js";
import { firmwareArchitectureCandidatesSchema } from "../domain/firmware/firmwareArchitectureCandidates.js";
import { parseFirmwareMmioSynthesis } from "../domain/firmware/firmwareMmioSynthesisParser.js";
import {
  buildLatticeIce40Bitstream,
  buildSyntheticRv32iFirmware,
  buildXilinx7Bitstream,
} from "../domain/firmware/fpgaBitstream.fixture.js";
import {
  XILINX7_FRAME_BYTES,
  XILINX7_RAMB18_DATA_BYTES,
  XILINX7_RAMB18_PARITY_BYTES,
} from "../domain/firmware/xilinx7Bitstream.js";
import { summarizeFpgaBitstream } from "../domain/analysisView/fpgaBitstreamSummary.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { FpgaBitstreamArtifactReader } from "./FpgaBitstreamArtifactReader.js";
import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";

const writeBitstream = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-fpga-", name, bytes);

const detectFirmwareArchitectures = async (path: string) => {
  const service = new FirmwareArchitectureCandidatesService(
    new FirmwareArchitectureCandidatesProvider(),
  );
  try {
    const res = await service.inspect({ path });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error.message);
    return firmwareArchitectureCandidatesSchema.parse(
      res.value.normalized_result,
    );
  } finally {
    await service.close();
  }
};

const inventoryEvidence = async (path: string) => {
  const inventory = await scanCanonicalArtifactInventory(path);
  return createEvidence(
    {
      kind: "archive",
      path,
      sha256: inventory.manifest.root_sha256,
      format: "fpga-bitstream",
    },
    { id: "native", name: "Native", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
    },
  );
};

describe("FpgaBitstreamArtifactReader", () => {
  it("extracts Xilinx 7-Series BRAM soft-core firmware and ranks RV32I via inspect_firmware_architecture_candidates", async () => {
    const rvFw = buildSyntheticRv32iFirmware({
      size: XILINX7_RAMB18_DATA_BYTES,
      banner: "XC7A35T-PICORV32\0",
    });
    const clb0 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x3c);
    const bitBytes = buildXilinx7Bitstream({
      designName: "rv32_soc;UserID=0XCAFEBABE",
      partName: "7a35ticsg324-1L",
      idcode: 0x0362_d093,
      clbFrames: [clb0],
      brams: [{ tileIndex: 3, yIndex: 0, data: rvFw }],
    });
    const path = await writeBitstream("artix7_rv32.bit", bitBytes);

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("fpga-bitstream");
    expect(snapshot.coverage).toMatchObject({
      scope: "container-entries",
      status: "complete",
    });
    const rootOcc = snapshot.occurrences.find((o) => o.logical_path === ".");
    expect(rootOcc?.format_metadata).toMatchObject({
      kind: "fpga-bitstream",
      vendor: "xilinx",
      device_name: "XC7A35T",
      frames: { bram_regions_extracted: 1, clb_frames: 1 },
    });

    // Summary projection stays compact while preserving exact counts.
    if (rootOcc?.format_metadata?.kind === "fpga-bitstream") {
      const summary = summarizeFpgaBitstream(rootOcc.format_metadata);
      expect(summary.kind).toBe("fpga-bitstream-summary");
      expect(summary.device_name).toBe("XC7A35T");
      expect(summary.frames.bram_regions_extracted).toBe(1);
    }

    const bramOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "bram/bt1_top_r00_c000_t03_y0.bin",
    );
    expect(bramOcc).toBeDefined();

    // Extract BRAM soft-core region and verify exact byte match + RISC-V detection!
    const outDir = await createTestTempDirectory("rea-fpga-extract-");
    const resourceScope = new ArtifactResourceScope();
    let extractedPath = "";
    let extractedBytes: Buffer = Buffer.alloc(0);
    try {
      const extraction = await extractArtifact({
        inputPath: path,
        inputFormat: "fpga-bitstream",
        outputRoot: join(outDir, "out"),
        occurrenceIds: [bramOcc!.occurrence_id],
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      expect(extraction.artifacts).toHaveLength(1);
      extractedPath = join(
        extraction.output_root,
        extraction.artifacts[0]!.relative_path,
      );
      extractedBytes = await readFile(extractedPath);
      expect(extractedBytes.equals(rvFw)).toBe(true);
    } finally {
      await resourceScope.close();
    }

    // Feed extracted BRAM directly into REA's architecture candidate analyzer.
    const archResult = await detectFirmwareArchitectures(extractedPath);
    const topFamilies = archResult.candidates
      .slice(0, 3)
      .map((c) => c.cpu_family);
    expect(topFamilies).toContain("riscv");

    // Stage 4: recover soft-core RISC-V MMIO peripheral accesses directly from extracted BRAM!
    const mmio = parseFirmwareMmioSynthesis({
      artifact: {
        path: extractedPath,
        sha256: "a".repeat(64),
        bytes: extractedBytes.length,
      },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: extractedBytes.length,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: extractedBytes,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(mmio.ok).toBe(true);
    if (!mmio.ok) return;
    const mmioAddresses = new Set(mmio.value.accesses.map((a) => a.address));
    expect(mmioAddresses.has("0x40000000")).toBe(true);
    expect(mmioAddresses.has("0x40000008")).toBe(true);
    expect(mmioAddresses.has("0x40010000")).toBe(true);
    expect(mmioAddresses.has("0x40010004")).toBe(true);
  });

  it("extracts Lattice iCE40 EBR soft-core firmware and ranks RV32I via inspect_firmware_architecture_candidates", async () => {
    const rvFw = buildSyntheticRv32iFirmware({
      size: 512,
      banner: "ICE40-RV32I\0",
    });
    const binBytes = buildLatticeIce40Bitstream({
      comments: ["icestorm riscv demo"],
      ebrBlocks: [{ bank: 0, slot: 0, bytes: rvFw }],
    });
    const path = await writeBitstream("ice40_rv32.bin", binBytes);

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("fpga-bitstream");
    expect(snapshot.coverage.status).toBe("complete");
    const ebrOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "bram/bank0_ebr00.bin",
    );
    expect(ebrOcc).toBeDefined();

    const outDir = await createTestTempDirectory("rea-fpga-ice40-extract-");
    const resourceScope = new ArtifactResourceScope();
    let extractedPath = "";
    try {
      const extraction = await extractArtifact({
        inputPath: path,
        inputFormat: "fpga-bitstream",
        outputRoot: join(outDir, "out"),
        occurrenceIds: [ebrOcc!.occurrence_id],
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      });
      extractedPath = join(
        extraction.output_root,
        extraction.artifacts[0]!.relative_path,
      );
      const extractedBytes = await readFile(extractedPath);
      expect(extractedBytes.equals(rvFw)).toBe(true);
    } finally {
      await resourceScope.close();
    }

    const archResult = await detectFirmwareArchitectures(extractedPath);
    const topFamilies = archResult.candidates
      .slice(0, 3)
      .map((c) => c.cpu_family);
    expect(topFamilies).toContain("riscv");
  });

  it("performs semantic bitstream diffing via compare_artifacts across BRAM, CLB fabric, config registers, and parity", async () => {
    const clbV1 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x44);
    const clbV2 = Buffer.alloc(XILINX7_FRAME_BYTES, 0x44);
    clbV2[12] = 0x99;

    const fwV1 = buildSyntheticRv32iFirmware({
      size: XILINX7_RAMB18_DATA_BYTES,
      patchImmediate: 0x41,
    });
    const fwV2 = buildSyntheticRv32iFirmware({
      size: XILINX7_RAMB18_DATA_BYTES,
      patchImmediate: 0x42, // single-instruction soft-core firmware patch
    });
    const parityV1 = Buffer.alloc(XILINX7_RAMB18_PARITY_BYTES);
    parityV1[0] = 0x01;
    const parityV2 = Buffer.alloc(XILINX7_RAMB18_PARITY_BYTES);
    parityV2[0] = 0x03;

    const baseOpts = {
      buildDate: "2026/01/15",
      buildTime: "10:00:00",
      wbstar: 0x0020_0000,
      clbFrames: [clbV1],
      brams: [
        { tileIndex: 0, yIndex: 0 as const, data: fwV1, parity: parityV1 },
      ],
    };

    const pBase = await writeBitstream(
      "v1.bit",
      buildXilinx7Bitstream(baseOpts),
    );
    // Scenario A: BRAM firmware patched + .bit timestamp changed; CLB & config registers untouched.
    const pBramPatch = await writeBitstream(
      "v2_bram_only.bit",
      buildXilinx7Bitstream({
        ...baseOpts,
        buildDate: "2026/02/20",
        buildTime: "18:45:00",
        brams: [
          { tileIndex: 0, yIndex: 0 as const, data: fwV2, parity: parityV1 },
        ],
      }),
    );
    // Scenario B: CLB logic modified only; BRAM & config registers untouched.
    const pClbPatch = await writeBitstream(
      "v2_clb_only.bit",
      buildXilinx7Bitstream({
        ...baseOpts,
        clbFrames: [clbV2],
      }),
    );
    // Scenario C: Security/MultiBoot register changed only; CLB & BRAM untouched.
    const pConfigPatch = await writeBitstream(
      "v2_config_only.bit",
      buildXilinx7Bitstream({
        ...baseOpts,
        wbstar: 0x0080_0000,
      }),
    );
    // Scenario D: Parity-only BRAM edit (2 KiB data identical, INITP_00 changed).
    const pParityPatch = await writeBitstream(
      "v2_parity_only.bit",
      buildXilinx7Bitstream({
        ...baseOpts,
        brams: [
          { tileIndex: 0, yIndex: 0 as const, data: fwV1, parity: parityV2 },
        ],
      }),
    );

    const [evBase, evBram, evClb, evConfig, evParity] = await Promise.all([
      inventoryEvidence(pBase),
      inventoryEvidence(pBramPatch),
      inventoryEvidence(pClbPatch),
      inventoryEvidence(pConfigPatch),
      inventoryEvidence(pParityPatch),
    ]);

    const diffBram = compareArtifacts(evBase, evBram);
    expect(diffBram.changes.map((c) => c.logical_path)).toEqual([
      ".",
      "bram/bt1_top_r00_c000_t00_y0.bin",
    ]);

    const diffClb = compareArtifacts(evBase, evClb);
    expect(diffClb.changes.map((c) => c.logical_path)).toEqual([
      ".",
      "frames/clb_logic.bin",
    ]);

    const diffConfig = compareArtifacts(evBase, evConfig);
    expect(diffConfig.changes.map((c) => c.logical_path)).toEqual([
      ".",
      "config/registers.json",
    ]);

    const diffParity = compareArtifacts(evBase, evParity);
    const parityChange = diffParity.changes.find(
      (c) => c.logical_path === "bram/bt1_top_r00_c000_t00_y0.bin",
    );
    expect(parityChange).toBeDefined();
    expect(parityChange?.dimensions).toEqual(["metadata"]);
  });

  it("marks encrypted Xilinx bitstreams encrypted and refuses opening encrypted/payload.bin", async () => {
    const encBytes = buildXilinx7Bitstream({
      mask: 0xffff_ffff,
      ctl0: (1 << 31) | (1 << 6),
      cbcIv: Buffer.alloc(16, 0xab),
      encryptedFdriBytes: Buffer.alloc(404, 0xcd),
      includeDesync: false,
      includeCrc: false,
    });
    const path = await writeBitstream("encrypted.bit", encBytes);

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    const encOcc = snapshot.occurrences.find(
      (o) => o.logical_path === "encrypted/payload.bin",
    );
    expect(encOcc).toMatchObject({
      encrypted: true,
      declared_size: 404,
      hash_status: "unavailable",
    });

    const scope = new ArtifactResourceScope();
    const reader = new FpgaBitstreamArtifactReader(path);
    try {
      const { entries } = await collectEntriesWithCoverage(reader);
      const entry = entries.find((e) => e.path === "encrypted/payload.bin");
      expect(entry?.encrypted).toBe(true);
      await expect(reader.open(entry!)).rejects.toThrow(/encrypted/iu);
    } finally {
      await reader.close();
      await scope.close();
    }
  });
});

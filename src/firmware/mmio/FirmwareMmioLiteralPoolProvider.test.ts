import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  XML_ELEMENT_DEPTH_ALLOWANCE,
  XML_ELEMENT_DEPTH_LIMIT,
} from "../../domain/xmlDocument.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import * as scannerModule from "../../domain/firmware/firmwareLiteralPoolScanner.js";
import { FIRMWARE_MMIO_BUDGETS } from "../../domain/firmware/firmwareMmio.js";
import { FirmwareMmioProvider } from "./FirmwareMmioProvider.js";

const DEFAULTS = {
  scan_offset: 0,
  mmio_only: false,
  max_scan_bytes: FIRMWARE_MMIO_BUDGETS.max_scan_bytes.default_value,
  max_window_instructions:
    FIRMWARE_MMIO_BUDGETS.max_window_instructions.default_value,
  max_representation_bytes:
    FIRMWARE_MMIO_BUDGETS.max_representation_bytes.default_value,
  max_svd_xml_nodes: FIRMWARE_MMIO_BUDGETS.max_svd_xml_nodes.default_value,
  max_svd_expanded_chars:
    FIRMWARE_MMIO_BUDGETS.max_svd_expanded_chars.default_value,
  max_file_bytes: FIRMWARE_MMIO_BUDGETS.max_file_bytes.default_value,
} as const;

/** Thumb-2 LDR.W R0,[PC,#imm12] loads with a peripheral pool word every 2 KiB. */
const thumb2LiteralLoads = (loadCount: number): Buffer => {
  const poolOff = loadCount * 4;
  const image = Buffer.alloc(poolOff + 4, 0x00);
  for (let i = 0; i < loadCount; i += 1) {
    const insnOff = i * 4;
    const blockEndPool = Math.min(
      poolOff,
      (Math.floor(insnOff / 2048) + 1) * 2048,
    );
    if (insnOff === blockEndPool) continue;
    const delta = blockEndPool - ((insnOff + 4) & ~3);
    if (delta >= 0 && delta <= 4095) {
      image.writeUInt16LE(0xf8df, insnOff);
      image.writeUInt16LE(delta & 0x0fff, insnOff + 2);
    }
  }
  for (let p = 2048; p <= poolOff; p += 2048)
    image.writeUInt32LE(0x4000_0004, p);
  return image;
};

describe("FirmwareMmioProvider literal-pool architectures", () => {
  it("honors cancellation during literal-pool scanning and returns typed failures", async () => {
    const dir = await createTestTempDirectory("rea-literal-pools-provider-");
    const fwPath = join(dir, "large_thumb.bin");
    const image = Buffer.alloc(192 * 1024, 0x00);
    for (let p = 0; p < image.length - 8; p += 2) {
      image.writeUInt16LE(0xbf00, p);
    }
    image.writeUInt16LE(0x4800, 0x00);
    image.writeUInt32LE(0xe000_ed08, 0x04);
    await writeFile(fwPath, image);

    const provider = new FirmwareMmioProvider();

    const preAbort = new AbortController();
    const preReason = new Error("caller-cancelled-before-scan");
    preAbort.abort(preReason);
    const cancelledBefore = await provider.inspect(
      {
        ...DEFAULTS,
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      },
      { signal: preAbort.signal },
    );
    expect(cancelledBefore.ok).toBe(false);
    if (cancelledBefore.ok) throw new Error("expected pre-scan cancellation");
    expect(cancelledBefore.error._tag).toBe("AnalysisCancelledError");
    expect(cancelledBefore.error.cause).toBe(preReason);

    const midAbort = new AbortController();
    const midReason = new Error("caller-cancelled-mid-scan");
    const realSteps = scannerModule.scanFirmwareLiteralPoolsSteps;
    const scanSpy = vi
      .spyOn(scannerModule, "scanFirmwareLiteralPoolsSteps")
      .mockImplementationOnce(function* (opts) {
        const inner = realSteps(opts);
        let next = inner.next();
        expect(next.done).toBe(false);
        if (!next.done) {
          midAbort.abort(midReason);
          yield next.value;
          next = inner.next();
        }
        while (!next.done) {
          yield next.value;
          next = inner.next();
        }
        return next.value;
      });
    const cancelledMid = await provider.inspect(
      {
        ...DEFAULTS,
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      },
      { signal: midAbort.signal },
    );
    scanSpy.mockRestore();
    expect(cancelledMid.ok).toBe(false);
    if (cancelledMid.ok) throw new Error("expected mid-scan cancellation");
    expect(cancelledMid.error._tag).toBe("AnalysisCancelledError");
    expect(cancelledMid.error.cause).toBe(midReason);

    const badAlign = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000001",
    });
    expect(badAlign.ok).toBe(false);
    if (badAlign.ok) throw new Error("expected alignment error");
    expect(badAlign.error._tag).toBe("AnalysisInputError");

    const badSvd = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: "<notDevice/>",
    });
    expect(badSvd.ok).toBe(false);
    if (badSvd.ok) throw new Error("expected SVD format error");
    expect(badSvd.error._tag).toBe("AnalysisInputError");

    const openDepth = "<cluster>".repeat(XML_ELEMENT_DEPTH_LIMIT);
    const closeDepth = "</cluster>".repeat(XML_ELEMENT_DEPTH_LIMIT);
    const deepXmlRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: `<device>${openDepth}x${closeDepth}</device>`,
    });
    expect(deepXmlRes.ok).toBe(false);
    if (deepXmlRes.ok) throw new Error("expected XML depth constraint");
    expect(deepXmlRes.error._tag).toBe("AnalysisResourceConstraintError");
    expect(projectAnalysisError(deepXmlRes.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: {
          boundary: "xml-element-depth",
          maximum: XML_ELEMENT_DEPTH_LIMIT,
          required: XML_ELEMENT_DEPTH_LIMIT + 1,
        },
        refusal: {
          kind: "fixed_ceiling",
          allowance: XML_ELEMENT_DEPTH_ALLOWANCE.name,
          allowance_kind: "parser",
          limit: XML_ELEMENT_DEPTH_LIMIT,
          unit: "levels",
        },
      },
      remediation: {
        action: expect.stringContaining("no runtime override"),
      },
    });

    const baseBlocks = Array.from(
      { length: 20 },
      (_, idx) =>
        `<addressBlock><offset>0x${(idx * 16).toString(16)}</offset><size>0x4</size><usage>registers</usage></addressBlock>`,
    ).join("");
    const derivedClones = Array.from(
      { length: 20 },
      (_, idx) =>
        `<peripheral derivedFrom="BASE_P"><name>P${String(idx)}</name><baseAddress>0x${(0x4000_0000 + (idx + 1) * 0x1000).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    const svdLimitRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: `<device><peripherals><peripheral><name>BASE_P</name><baseAddress>0x40000000</baseAddress>${baseBlocks}</peripheral>${derivedClones}</peripherals></device>`,
      max_svd_xml_nodes: 300,
    });
    expect(svdLimitRes.ok).toBe(false);
    if (svdLimitRes.ok) throw new Error("expected SVD expansion limit");
    expect(svdLimitRes.error._tag).toBe("AnalysisResourceConstraintError");
    expect(svdLimitRes.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_svd_xml_nodes",
      effective_value: 300,
      required_value: 21 * 20,
    });

    // Four 200-element clusters report the complete measured requirement (1600), which succeeds on retry;
    // early XML node-limit stops omit required_value when the unparsed remainder is unknown.
    const fourClustersXml = `<device><peripherals>${Array.from(
      { length: 4 },
      (_, i) =>
        `<peripheral><name>CL_${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x10000).toString(16)}</baseAddress><registers><cluster><name>C%s</name><addressOffset>0x0</addressOffset><dim>200</dim><dimIncrement>0x8</dimIncrement><register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size></register></cluster></registers></peripheral>`,
    ).join("")}</peripherals></device>`;
    const clusterBudgetRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: fourClustersXml,
      max_svd_xml_nodes: 500,
    });
    expect(clusterBudgetRes.ok).toBe(false);
    if (clusterBudgetRes.ok) throw new Error("expected cluster budget refusal");
    expect(clusterBudgetRes.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_svd_xml_nodes",
      effective_value: 500,
      required_value: 1600,
    });
    const clusterRetryRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: fourClustersXml,
      max_svd_xml_nodes: 1600,
    });
    expect(clusterRetryRes.ok).toBe(true);

    const earlyXmlStopRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: `<device><peripherals>${"<peripheral/>".repeat(30)}</peripherals></device>`,
      max_svd_xml_nodes: 16,
    });
    expect(earlyXmlStopRes.ok).toBe(false);
    if (earlyXmlStopRes.ok) throw new Error("expected early XML node limit");
    expect(earlyXmlStopRes.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_svd_xml_nodes",
      effective_value: 16,
    });
    expect(earlyXmlStopRes.error.limit).not.toHaveProperty("required_value");

    const fileLimitRes = await provider.inspect({
      ...DEFAULTS,
      path: fwPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      max_file_bytes: 64,
    });
    expect(fileLimitRes.ok).toBe(false);
    if (fileLimitRes.ok) throw new Error("expected file size limit");
    expect(fileLimitRes.error._tag).toBe("AnalysisResourceConstraintError");
    expect(fileLimitRes.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 64,
      required_value: image.length,
    });

    const longName = "P".repeat(2048);
    const repLoads = Buffer.alloc(32, 0x00);
    repLoads.writeUInt16LE(0x4803, 0x00);
    repLoads.writeUInt16LE(0x4903, 0x02);
    repLoads.writeUInt16LE(0x4a02, 0x04);
    repLoads.writeUInt16LE(0x4b02, 0x06);
    repLoads.writeUInt32LE(0x4000_0000, 0x10);
    const repLoadsPath = join(dir, "rep_loads.bin");
    await writeFile(repLoadsPath, repLoads);
    const repLimitRes = await provider.inspect({
      ...DEFAULTS,
      path: repLoadsPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: `<device><peripherals><peripheral><name>${longName}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x10</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`,
      max_representation_bytes: 4096,
    });
    expect(repLimitRes.ok).toBe(false);
    if (repLimitRes.ok) throw new Error("expected representation byte limit");
    expect(repLimitRes.error._tag).toBe("AnalysisResourceConstraintError");
    expect(repLimitRes.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_representation_bytes",
      effective_value: 4096,
      required_value: expect.any(Number),
    });
    const repLimit = repLimitRes.error.limit;
    if (
      repLimit === undefined ||
      !("required_value" in repLimit) ||
      typeof repLimit.required_value !== "number"
    ) {
      throw new Error("expected parameter limit with numeric required_value");
    }
    expect(repLimit.required_value).toBeGreaterThan(4 * 2048);

    await provider.close();
  });

  it("completes a default call past 16384 loads, which an ESP32 IROM segment exceeds", async () => {
    const dir = await createTestTempDirectory("rea-literal-pools-default-");
    const binPath = join(dir, "many_loads.bin");
    await writeFile(binPath, thumb2LiteralLoads(20_000));
    const provider = new FirmwareMmioProvider();
    const res = await provider.inspect({
      ...DEFAULTS,
      path: binPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
    });
    if (!res.ok) throw res.error;
    expect(res.value.accesses.length).toBeGreaterThan(16_384);
    expect(res.value.decoder).toMatchObject({
      kind: "literal_pool",
      resolved_pool_loads: res.value.accesses.length,
    });
    expect(res.value.coverage.status).toBe("complete");
    await provider.close();
  });

  it("cancels promptly on 16384 repeated 1 MiB SVD peripheral attributions without string-hash stalls", async () => {
    const dir = await createTestTempDirectory("rea-literal-pools-svd-cancel-");
    const provider = new FirmwareMmioProvider();
    // 16384 Thumb-2 LDR.W literal loads (4 bytes each) and their pool words.
    const image = thumb2LiteralLoads(16_384);
    const binPath = join(dir, "many_svd_loads.bin");
    await writeFile(binPath, image);

    const megaName = "S".repeat(1024 * 1024);
    const svdXml = `<device><peripherals><peripheral><name>${megaName}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`;

    const controller = new AbortController();
    const abortReason = { reason: "cancel-during-repeated-svd" };
    const timer = setTimeout(() => controller.abort(abortReason), 10);
    const started = performance.now();
    const res = await provider.inspect(
      {
        ...DEFAULTS,
        path: binPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: svdXml,
      },
      { signal: controller.signal },
    );
    clearTimeout(timer);
    const elapsedMs = performance.now() - started;

    expect(res.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(1500);
    await provider.close();
  });

  it("refuses 16384 loads of one 1 MiB SVD peripheral name without rescanning the name per access", async () => {
    const dir = await createTestTempDirectory("rea-literal-pools-svd-refuse-");
    const provider = new FirmwareMmioProvider();
    const binPath = join(dir, "many_svd_loads.bin");
    await writeFile(binPath, thumb2LiteralLoads(16_384));
    const megaName = "S".repeat(1024 * 1024);
    const svdXml = `<device><peripherals><peripheral><name>${megaName}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`;

    const started = performance.now();
    const res = await provider.inspect({
      ...DEFAULTS,
      path: binPath,
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: svdXml,
    });
    const elapsedMs = performance.now() - started;
    await provider.close();

    if (res.ok) throw new Error("expected representation refusal");
    expect(res.error.limit).toMatchObject({
      parameter: "max_representation_bytes",
      effective_value: DEFAULTS.max_representation_bytes,
    });
    // Measuring the name once per peripheral keeps refusal well under the
    // seconds that per-access byte counting and key copying of 16 GiB took.
    expect(elapsedMs).toBeLessThan(3000);
  });
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  XML_ELEMENT_DEPTH_ALLOWANCE,
  XML_ELEMENT_DEPTH_LIMIT,
} from "../../domain/xmlDocument.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import * as regions from "../../domain/firmware/firmwareLiteralPoolRegions.js";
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

const THUMB_INPUT = {
  ...DEFAULTS,
  architecture: "arm-thumb",
  base_address: "0x08000000",
} as const;
const THUMB_IMAGE_BYTES = 192 * 1024;

const thumbImage = async (): Promise<string> => {
  const dir = await createTestTempDirectory("rea-literal-pools-provider-");
  const path = join(dir, "large_thumb.bin");
  const image = Buffer.alloc(THUMB_IMAGE_BYTES);
  for (let offset = 0; offset < image.length - 8; offset += 2)
    image.writeUInt16LE(0xbf00, offset);
  image.writeUInt16LE(0x4800, 0);
  image.writeUInt32LE(0xe000_ed08, 4);
  await writeFile(path, image);
  return path;
};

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

const repeatedSvdLoads = async () => {
  const dir = await createTestTempDirectory("rea-literal-pools-svd-");
  const path = join(dir, "many_svd_loads.bin");
  await writeFile(path, thumb2LiteralLoads(16_384));
  const megaName = "S".repeat(1024 * 1024);
  const svdXml = `<device><peripherals><peripheral><name>${megaName}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`;
  return {
    ...DEFAULTS,
    path,
    architecture: "arm-thumb" as const,
    base_address: "0x08000000",
    svd_xml: svdXml,
  };
};

describe("FirmwareMmioProvider literal-pool architectures", () => {
  it("honors cancellation before and during literal-pool scanning", async () => {
    const path = await thumbImage();
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const input = { ...THUMB_INPUT, path };

    const before = new AbortController();
    const beforeReason = new Error("caller-cancelled-before-scan");
    before.abort(beforeReason);
    const beforeResult = await provider.inspect(input, {
      signal: before.signal,
    });
    if (beforeResult.ok) throw new Error("Expected cancellation");
    expect(beforeResult.error._tag).toBe("AnalysisCancelledError");
    expect(beforeResult.error.cause).toBe(beforeReason);

    const during = new AbortController();
    const duringReason = new Error("caller-cancelled-mid-scan");
    const realSteps = scannerModule.scanFirmwareLiteralPoolsSteps;
    const scan = vi
      .spyOn(scannerModule, "scanFirmwareLiteralPoolsSteps")
      .mockImplementationOnce(function* (options) {
        const steps = realSteps(options);
        const first = steps.next();
        if (first.done) throw new Error("Expected the scan to yield");
        during.abort(duringReason);
        yield first.value;
        return yield* steps;
      });
    onTestFinished(() => scan.mockRestore());
    const duringResult = await provider.inspect(input, {
      signal: during.signal,
    });
    if (duringResult.ok) throw new Error("Expected cancellation");
    expect(duringResult.error._tag).toBe("AnalysisCancelledError");
    expect(duringResult.error.cause).toBe(duringReason);
  });

  it.each([
    ["an unaligned base address", { base_address: "0x08000001" }],
    ["an SVD without a device", { svd_xml: "<notDevice/>" }],
  ])("refuses %s as invalid input", async (_name, options) => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    expect(
      await provider.inspect({
        ...THUMB_INPUT,
        path: await thumbImage(),
        ...options,
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
  });

  it("refuses SVD elements nested past the fixed XML depth", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const open = "<cluster>".repeat(XML_ELEMENT_DEPTH_LIMIT);
    const close = "</cluster>".repeat(XML_ELEMENT_DEPTH_LIMIT);
    const result = await provider.inspect({
      ...THUMB_INPUT,
      path: await thumbImage(),
      svd_xml: `<device>${open}x${close}</device>`,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected XML depth constraint");
    expect(result.error._tag).toBe("AnalysisResourceConstraintError");
    expect(projectAnalysisError(result.error)).toMatchObject({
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
  });

  const derivedSvd = () => {
    const blocks = Array.from(
      { length: 20 },
      (_, index) =>
        `<addressBlock><offset>0x${(index * 16).toString(16)}</offset><size>0x4</size><usage>registers</usage></addressBlock>`,
    ).join("");
    const clones = Array.from(
      { length: 20 },
      (_, index) =>
        `<peripheral derivedFrom="BASE_P"><name>P${String(index)}</name><baseAddress>0x${(0x4000_0000 + (index + 1) * 0x1000).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    return `<device><peripherals><peripheral><name>BASE_P</name><baseAddress>0x40000000</baseAddress>${blocks}</peripheral>${clones}</peripherals></device>`;
  };
  const clusterSvd = `<device><peripherals>${Array.from(
    { length: 4 },
    (_, index) =>
      `<peripheral><name>CL_${String(index)}</name><baseAddress>0x${(0x4000_0000 + index * 0x10000).toString(16)}</baseAddress><registers><cluster><name>C%s</name><addressOffset>0x0</addressOffset><dim>200</dim><dimIncrement>0x8</dimIncrement><register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size></register></cluster></registers></peripheral>`,
  ).join("")}</peripherals></device>`;

  it.each([
    {
      name: "derived peripherals",
      options: { svd_xml: derivedSvd(), max_svd_xml_nodes: 300 },
      limit: {
        parameter: "max_svd_xml_nodes",
        effective_value: 300,
        required_value: 21 * 20,
      },
    },
    {
      name: "expanded clusters",
      options: { svd_xml: clusterSvd, max_svd_xml_nodes: 500 },
      limit: {
        parameter: "max_svd_xml_nodes",
        effective_value: 500,
        required_value: 1600,
      },
    },
    {
      name: "the image",
      options: { max_file_bytes: 64 },
      limit: {
        parameter: "max_file_bytes",
        effective_value: 64,
        required_value: THUMB_IMAGE_BYTES,
      },
    },
  ])("states the budget $name need", async ({ options, limit }) => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const input = { ...THUMB_INPUT, path: await thumbImage(), ...options };
    expect(await provider.inspect(input)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        limit: { control_kind: "parameter", ...limit },
      },
    });
    expect(
      await provider.inspect({
        ...input,
        [limit.parameter]: limit.required_value,
      }),
    ).toMatchObject({ ok: true });
  });

  it("stops at the XML node budget without claiming a required value", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const result = await provider.inspect({
      ...THUMB_INPUT,
      path: await thumbImage(),
      svd_xml: `<device><peripherals>${"<peripheral/>".repeat(30)}</peripherals></device>`,
      max_svd_xml_nodes: 16,
    });
    if (result.ok) throw new Error("Expected an XML node limit");
    expect(result.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_svd_xml_nodes",
      effective_value: 16,
    });
    expect(result.error.limit).not.toHaveProperty("required_value");
  });

  it("counts a peripheral name once per access against the result budget", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const dir = await createTestTempDirectory("rea-literal-pools-names-");
    const path = join(dir, "repeated-loads.bin");
    const loads = Buffer.alloc(32);
    for (const [index, opcode] of [0x4803, 0x4903, 0x4a02, 0x4b02].entries())
      loads.writeUInt16LE(opcode, index * 2);
    loads.writeUInt32LE(0x4000_0000, 0x10);
    await writeFile(path, loads);
    const result = await provider.inspect({
      ...THUMB_INPUT,
      path,
      svd_xml: `<device><peripherals><peripheral><name>${"P".repeat(2048)}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x10</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`,
      max_representation_bytes: 4096,
    });
    if (result.ok) throw new Error("Expected a result byte limit");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: {
        control_kind: "parameter",
        parameter: "max_representation_bytes",
        effective_value: 4096,
        required_value: expect.any(Number),
      },
    });
    const { required_value } = result.error.limit as { required_value: number };
    expect(required_value).toBeGreaterThan(4 * 2048);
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

  it("honors caller cancellation while attributing repeated loads to the same SVD peripheral", async () => {
    const input = await repeatedSvdLoads();
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const controller = new AbortController();
    const reason = new Error("cancel during repeated SVD attribution");
    const createClassifier = regions.createConstantClassifier;
    let matches = 0;
    let abort: NodeJS.Immediate | undefined;
    const classifier = vi
      .spyOn(regions, "createConstantClassifier")
      .mockImplementationOnce((context) => {
        const classify = createClassifier(context);
        return (value) => {
          const match = classify(value);
          if (match.svdPeripheral !== null) {
            matches += 1;
            if (matches === 2)
              abort = setImmediate(() => controller.abort(reason));
          }
          return match;
        };
      });
    try {
      const result = await provider.inspect(input, {
        signal: controller.signal,
      });
      if (result.ok) throw new Error("expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(reason);
      expect(matches).toBe(2);
    } finally {
      clearImmediate(abort);
      classifier.mockRestore();
    }
  });

  it("refuses 16384 loads of one 1 MiB SVD peripheral name without rescanning the name per access", async () => {
    const input = await repeatedSvdLoads();
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const started = performance.now();
    const res = await provider.inspect(input);
    const elapsedMs = performance.now() - started;

    if (res.ok) throw new Error("expected representation refusal");
    expect(res.error.limit).toMatchObject({
      parameter: "max_representation_bytes",
      effective_value: DEFAULTS.max_representation_bytes,
    });
    expect(elapsedMs).toBeLessThan(3000);
  });
});

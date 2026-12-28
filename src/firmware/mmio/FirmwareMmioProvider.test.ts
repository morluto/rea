import { artifactRangeReads } from "../../../tests/fixtures/artifactRangeReads.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisTargetFailureError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { inspectFirmwareMmioInputSchema } from "../../domain/firmware/firmwareMmio.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../../domain/xmlDocument.js";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { expectXmlElementDepthRefusal } from "../../../tests/support/expectXmlElementDepthRefusal.js";
import { FirmwareMmioProvider } from "./FirmwareMmioProvider.js";
import { expectAdjustableBudgetRefusal } from "../../../tests/support/expectAdjustableBudgetRefusal.js";

const mmioImage = () => {
  const image = Buffer.alloc(128);
  image.writeUInt32LE(0x400137b7, 0);
  image.writeUInt32LE(0x0047a703, 4);
  return image;
};

const request = async (
  image: Buffer,
  options: Readonly<Record<string, unknown>> = {},
) => {
  const dir = await createTestTempDirectory("rea-fw-mmio-");
  const path = join(dir, "fw.bin");
  await writeFile(path, image);
  return inspectFirmwareMmioInputSchema.parse({
    path,
    architecture: "riscv32",
    base_address: "0x08000000",
    ...options,
  });
};

const peripheralSvd = (name: string) =>
  `<device><peripherals><peripheral><name>${name}</name><baseAddress>0x40000000</baseAddress></peripheral></peripherals></device>`;

describe("FirmwareMmioProvider", () => {
  it("covers a whole application image past 256 KiB and 512 accesses with default controls", async () => {
    const dir = await createTestTempDirectory("rea-fw-mmio-defaults-");
    const fwPath = join(dir, "app.bin");
    const image = Buffer.alloc(320 * 1024, 0);
    for (let i = 0; i < 600; i += 1) {
      const at = i * 544;
      image.writeUInt32LE(0x400137b7, at);
      image.writeUInt32LE(0x0047a703, at + 4);
    }
    await writeFile(fwPath, image);
    const provider = new FirmwareMmioProvider();
    const res = await provider.inspect(
      inspectFirmwareMmioInputSchema.parse({
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x08000000",
      }),
    );
    await provider.close();
    if (!res.ok) throw res.error;
    expect(res.value.coverage).toMatchObject({
      status: "complete",
      available_from_offset_bytes: image.length,
    });
    expect(res.value.counts.loads).toBe(600);
    expect(res.value.accesses).toHaveLength(600);
    expect(res.value.limitations.join("\n")).not.toContain("omitted");
  });

  it("streams whole-file SHA-256 and reads only the bounded scan slice at non-zero offsets", async () => {
    const dir = await createTestTempDirectory("rea-fw-mmio-slice-");
    const fwPath = join(dir, "large.bin");
    const image = Buffer.alloc(128 * 1024, 0);
    const offset = 0x10040;
    image.writeUInt32LE(0x400137b7, offset);
    image.writeUInt32LE(0x0047a703, offset + 4);
    await writeFile(fwPath, image);
    const expectedSha256 = createHash("sha256").update(image).digest("hex");

    const probe = artifactRangeReads();
    const provider = new FirmwareMmioProvider(probe);

    const input = inspectFirmwareMmioInputSchema.parse({
      path: fwPath,
      architecture: "riscv32",
      base_address: "0x08000000",
      scan_offset: offset,
      max_scan_bytes: 32,
    });
    const res = await provider.inspect(input);
    await provider.close();

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.artifact).toEqual({
      path: fwPath,
      sha256: expectedSha256,
      bytes: image.length,
    });
    expect(res.value.accesses[0]?.address).toBe("0x40013004");
    expect(probe.reads).toEqual([{ offset, length: 32 }]);
    expect(probe.handles.map((file) => file.fd)).toEqual([-1]);
  });

  it.each([
    ["max_file_bytes", { max_file_bytes: 32 }],
    [
      "max_svd_xml_nodes",
      { max_svd_xml_nodes: 3, svd_xml: peripheralSvd("TIM2") },
    ],
    [
      "max_svd_expanded_chars",
      { max_svd_expanded_chars: 64, svd_xml: peripheralSvd("P".repeat(128)) },
    ],
  ])("refuses %s as an adjustable budget", async (control, options) => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const { projected } = expectAdjustableBudgetRefusal(
      await provider.inspect(await request(mmioImage(), options)),
      "inspect_firmware_mmio",
      control,
    );
    expect(projected.details).toMatchObject({ limit: { parameter: control } });
  });

  it("reports a deep svd_xml as the XML element-depth ceiling", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const depth = XML_ELEMENT_DEPTH_LIMIT + 1;
    const result = await provider.inspect(
      await request(mmioImage(), {
        svd_xml: `${"<device>".repeat(depth)}${"</device>".repeat(depth)}`,
      }),
    );
    if (result.ok) throw new Error("Expected xml-element-depth refusal");
    expectXmlElementDepthRefusal(result.error);
  });

  it("returns the caller's reason when a read is cancelled", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const reason = { reason: "caller-aborted-mmio-read" };
    const result = await provider.inspect(await request(mmioImage()), {
      signal: AbortSignal.abort(reason),
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
  });

  it("reports a short read as a changed artifact and closes the file", async () => {
    const fault = artifactRangeReads(0);
    const provider = closedAfterTest(new FirmwareMmioProvider(fault));
    const result = await provider.inspect(
      await request(mmioImage(), { scan_offset: 32, max_scan_bytes: 32 }),
    );
    expect(fault.reads).toMatchObject([{ offset: 32 }]);
    expect(fault.handles.map((file) => file.fd)).toEqual([-1]);
    if (result.ok) throw new Error("Expected read-coverage failure");
    expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
  });

  it.each([
    [
      "a misaligned scan offset",
      {
        architecture: "mips32be",
        base_address: "0xbfc00000",
        scan_offset: 2,
      },
      { path: ["scan_offset"], reason: "invalid_format" },
    ],
    [
      "a base address past 32 bits",
      { base_address: "0x100000000" },
      { path: ["base_address"], reason: "out_of_range" },
    ],
  ])("attributes %s to the caller's input", async (_name, options, issue) => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const result = await provider.inspect(
      await request(Buffer.alloc(64), options),
    );
    if (result.ok || !(result.error instanceof AnalysisInputError))
      throw new Error("Expected an input error");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: { issues: [issue] },
    });
  });

  it("reports a one-byte image as a target failure", async () => {
    const provider = closedAfterTest(new FirmwareMmioProvider());
    const result = await provider.inspect(await request(Buffer.alloc(1)));
    if (result.ok) throw new Error("Expected short target failure");
    expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
  });
});

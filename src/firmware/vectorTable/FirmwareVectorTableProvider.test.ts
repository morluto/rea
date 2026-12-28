import { artifactRangeReads } from "../../../tests/fixtures/artifactRangeReads.js";
import { expectXmlElementDepthRefusal } from "../../../tests/support/expectXmlElementDepthRefusal.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { inspectFirmwareVectorTableInputSchema } from "../../domain/firmware/firmwareVectorTable.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../../domain/xmlDocument.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { FirmwareVectorTableProvider } from "./FirmwareVectorTableProvider.js";
import { expectAdjustableBudgetRefusal } from "../../../tests/support/expectAdjustableBudgetRefusal.js";

const vectorImage = () => {
  const image = Buffer.alloc(128);
  image.writeUInt32LE(0x20010000, 0);
  image.writeUInt32LE(0x08000081, 4);
  return image;
};

const request = async (
  image: Buffer,
  options: Readonly<Record<string, unknown>> = {},
) => {
  const dir = await createTestTempDirectory("rea-fw-vt-");
  const path = join(dir, "fw.bin");
  await writeFile(path, image);
  return inspectFirmwareVectorTableInputSchema.parse({
    path,
    architecture: "armv7-m",
    base_address: "0x08000000",
    ...options,
  });
};

const interruptSvd = (interruptName: string, peripheral: string) =>
  `<device><peripherals><peripheral><name>${peripheral}</name><interrupt>${interruptName}<value>0</value></interrupt></peripheral></peripherals></device>`;

describe("FirmwareVectorTableProvider", () => {
  it("streams whole-file SHA-256 and reads only the bounded vector-table slice at non-zero offsets", async () => {
    const dir = await createTestTempDirectory("rea-fw-vt-slice-");
    const fwPath = join(dir, "large.bin");
    const image = Buffer.alloc(256 * 1024, 0xff);
    const offset = 0x20080;
    image.writeUInt32LE(0x20020000, offset);
    image.writeUInt32LE(0x08020101, offset + 4);
    await writeFile(fwPath, image);
    const expectedSha256 = createHash("sha256").update(image).digest("hex");

    const probe = artifactRangeReads();
    const provider = new FirmwareVectorTableProvider(probe);

    const input = inspectFirmwareVectorTableInputSchema.parse({
      path: fwPath,
      architecture: "armv7-m",
      base_address: "0x08000000",
      vector_table_offset: offset,
      max_entries: 16,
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
    expect(res.value.vector_table_address).toBe("0x8020080");
    expect(res.value.reset_code_address).toBe("0x8020100");
    expect(probe.maxBufferBytes).toBeLessThanOrEqual(65536);
    expect(probe.reads).toEqual([{ offset, length: 68 }]);
    expect(probe.handles.map((file) => file.fd)).toEqual([-1]);
  });

  it.each([
    {
      control: "max_file_bytes",
      options: { max_file_bytes: 32 },
      limit: { effective_value: 32, required_value: 128 },
      unit: "bytes",
    },
    {
      control: "max_svd_xml_nodes",
      options: {
        max_svd_xml_nodes: 3,
        svd_xml: interruptSvd("<name>TIM2</name>", "TIM2"),
      },
      limit: { effective_value: 3 },
      unit: "count",
    },
    ...["<name>IRQ0</name>", ""].map((interruptName) => ({
      control: "max_svd_expanded_chars",
      options: {
        max_svd_expanded_chars: 64,
        svd_xml: interruptSvd(interruptName, "U".repeat(128)),
      },
      limit: { effective_value: 64 },
      unit: "count",
    })),
  ])(
    "refuses $control as an adjustable budget %#",
    async ({ control, options, limit, unit }) => {
      const provider = closedAfterTest(new FirmwareVectorTableProvider());
      const { error, projected } = expectAdjustableBudgetRefusal(
        await provider.inspect(await request(vectorImage(), options)),
        "inspect_firmware_vector_table",
        control,
      );
      expect(error.remediationAction).toBeUndefined();
      expect(projected.details).toMatchObject({
        limit: {
          control_kind: "parameter",
          parameter: control,
          unit,
          applies_at: "next_call",
          ...limit,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_firmware_vector_table",
          control,
          ...limit,
        },
      });
    },
  );

  it("returns the caller's reason when a read is cancelled", async () => {
    const provider = closedAfterTest(new FirmwareVectorTableProvider());
    const reason = { reason: "caller-aborted-vector-read" };
    const result = await provider.inspect(await request(vectorImage()), {
      signal: AbortSignal.abort(reason),
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
  });

  it("reports a short read as a changed artifact and closes the file", async () => {
    const fault = artifactRangeReads(0);
    const provider = closedAfterTest(new FirmwareVectorTableProvider(fault));
    const result = await provider.inspect(
      await request(vectorImage(), { vector_table_offset: 64, max_entries: 8 }),
    );
    expect(fault.reads).toMatchObject([{ offset: 64 }]);
    expect(fault.handles.map((file) => file.fd)).toEqual([-1]);
    if (result.ok) throw new Error("Expected read-coverage failure");
    expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
  });

  it("reports a deep well-formed svd_xml as the XML element-depth ceiling", async () => {
    const provider = closedAfterTest(new FirmwareVectorTableProvider());
    const result = await provider.inspect(
      await request(vectorImage(), {
        svd_xml: `<device>${"<a>".repeat(XML_ELEMENT_DEPTH_LIMIT)}x${"</a>".repeat(XML_ELEMENT_DEPTH_LIMIT)}</device>`,
      }),
    );
    if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
      throw new Error("expected the XML depth ceiling");
    expectXmlElementDepthRefusal(
      result.error,
      `XML element depth exceeds ${String(XML_ELEMENT_DEPTH_LIMIT)}. This release has no runtime override for this ceiling.`,
    );
  });

  it.each([
    {
      name: "an SVD with another root",
      options: { svd_xml: "<wrong/>" },
      issue: { path: ["svd_xml"], reason: "invalid_format" },
      action: "svd_xml",
    },
    {
      name: "an SVD with a DOCTYPE",
      options: { svd_xml: '<!DOCTYPE device SYSTEM "x.dtd"><device/>' },
      issue: { path: ["svd_xml"], reason: "invalid_format" },
      action: "svd_xml",
    },
    {
      name: "a table offset past the image",
      options: { vector_table_offset: 124 },
      issue: {
        path: ["vector_table_offset"],
        reason: "out_of_range",
        maximum: 120,
      },
      action: "Pass a 4-byte aligned vector_table_offset between 0 and 120",
    },
    {
      name: "a table address past 32 bits",
      options: {
        architecture: "riscv",
        base_address: "0xfffffff8",
        vector_table_offset: 16,
      },
      issue: { path: ["vector_table_offset"], reason: "out_of_range" },
      related: ["base_address", "vector_table_offset"],
      action: "vector_table_offset",
    },
    {
      name: "an AVR table offset past the image",
      image: Buffer.alloc(8),
      options: {
        architecture: "avr",
        base_address: "0x00000000",
        vector_table_offset: 8,
      },
      issue: { path: ["vector_table_offset"], maximum: 6 },
      action: "Pass a 2-byte aligned vector_table_offset between 0 and 6",
    },
  ])(
    "attributes $name to the caller's input",
    async ({ image = vectorImage(), options, issue, related, action }) => {
      const provider = closedAfterTest(new FirmwareVectorTableProvider());
      const result = await provider.inspect(await request(image, options));
      if (result.ok || !(result.error instanceof AnalysisInputError))
        throw new Error("Expected an input error");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        remediation: { action: expect.stringContaining(action) },
        details: {
          operation: "inspect_firmware_vector_table",
          issues: [issue],
          related_parameters: related ?? issue.path,
        },
      });
    },
  );

  it("reports an image too short for a table at offset 0 as a target failure", async () => {
    const provider = closedAfterTest(new FirmwareVectorTableProvider());
    const result = await provider.inspect(await request(Buffer.alloc(4)));
    if (result.ok) throw new Error("Expected short target failure");
    expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
  });

  it("reads an ARM literal target far past the vector table", async () => {
    const provider = closedAfterTest(new FirmwareVectorTableProvider());
    const image = Buffer.alloc(0x1024, 0xff);
    image.writeUInt32LE(0xe59f_fffc, 0x1c);
    image.writeUInt32LE(0x0000_8000, 0x1020);
    const result = await provider.inspect(
      await request(image, {
        architecture: "arm-a-r",
        base_address: "0x00000000",
      }),
    );
    if (!result.ok) throw result.error;
    expect(result.value.arm_ar_slots[7]).toMatchObject({
      name: "FIQ",
      literal_pool_address: "0x1020",
      target_code_address: "0x8000",
    });
  });
});

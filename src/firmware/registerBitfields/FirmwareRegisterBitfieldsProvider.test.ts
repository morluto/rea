import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { inspectFirmwareRegisterBitfieldsInputSchema } from "../../domain/firmware/firmwareRegisterBitfields.js";
import {
  buildThumbRmwAndPollImage,
  SAMPLE_RCC_SVD_XML,
} from "../../domain/firmware/firmwareRegisterBitfields.fixture.js";
import { FirmwareRegisterBitfieldsProvider } from "./FirmwareRegisterBitfieldsProvider.js";

const handleBackedLstat = async (p: string) => {
  const s = await lstat(p, { bigint: true });
  if (s.isSymbolicLink()) return s;
  const fh = await open(p, "r");
  try {
    return await fh.stat({ bigint: true });
  } finally {
    await fh.close();
  }
};

describe("FirmwareRegisterBitfieldsProvider", () => {
  it("returns typed resource, XML depth, integrity, and cancellation failures", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-prov-");
    const fwPath = join(dir, "stm32.bin");
    const img = buildThumbRmwAndPollImage();
    await writeFile(fwPath, img);

    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    const okRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: SAMPLE_RCC_SVD_XML,
      }),
    );
    expect(okRes.ok).toBe(true);

    // 1030-deep nested XML must fail closed with AnalysisResourceConstraintError
    const deepXml = `${"<d>".repeat(1030)}${"</d>".repeat(1030)}`;
    const depthRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: deepXml,
      }),
    );
    expect(depthRes.ok).toBe(false);
    if (!depthRes.ok) {
      expect(depthRes.error).toBeInstanceOf(AnalysisResourceConstraintError);
    }

    const hugeDescXml = `<device><name>D</name><description>${"x".repeat(512)}</description><peripherals></peripherals></device>`;
    const xmlBytesRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: hugeDescXml,
        max_svd_xml_bytes: 128,
      }),
    );
    expect(xmlBytesRes.ok).toBe(false);
    if (!xmlBytesRes.ok) {
      expect(xmlBytesRes.error).toBeInstanceOf(AnalysisResourceConstraintError);
      if (xmlBytesRes.error instanceof AnalysisResourceConstraintError) {
        expect(xmlBytesRes.error.limit).toMatchObject({
          parameter: "max_svd_xml_bytes",
          effective_value: 128,
          required_value: Buffer.byteLength(hugeDescXml, "utf8"),
        });
      }
    }

    const sizeRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        max_file_bytes: 8,
      }),
    );
    expect(sizeRes.ok).toBe(false);
    if (!sizeRes.ok) {
      expect(sizeRes.error).toBeInstanceOf(AnalysisResourceConstraintError);
    }

    const badAlign = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-a32",
        base_address: "0x00000000",
        scan_offset: 2,
      }),
    );
    expect(badAlign.ok).toBe(false);
    if (!badAlign.ok) {
      expect(badAlign.error).toBeInstanceOf(AnalysisInputError);
    }

    // Overflowing 32-bit address space (0xfffffff0 + 32 > 0x100000000) must fail closed with AnalysisInputError
    const overflowAddr = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0xfffffff0",
      }),
    );
    expect(overflowAddr.ok).toBe(false);
    if (!overflowAddr.ok) {
      expect(overflowAddr.error).toBeInstanceOf(AnalysisInputError);
    }

    // 5-byte arm-a32 file and truncated 32-bit Thumb-2 tail must report coverage.status === "partial"
    const fiveBytePath = join(dir, "five_a32.bin");
    await writeFile(fiveBytePath, Buffer.from([0, 0, 0xa0, 0xe1, 0xff]));
    const fiveRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fiveBytePath,
        architecture: "arm-a32",
        base_address: "0x00000000",
      }),
    );
    expect(fiveRes.ok).toBe(true);
    if (fiveRes.ok) {
      expect(fiveRes.value.coverage).toEqual({
        status: "partial",
        examined_bytes: 4,
        available_from_offset_bytes: 5,
      });
    }

    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const cancelRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      }),
      { signal: controller.signal },
    );
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.error).toBeInstanceOf(AnalysisCancelledError);
    }

    let mutated = false;
    const mutatingProvider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: {
        lstat: handleBackedLstat,
        realpath,
        open: async (p, flags, mode) => {
          const fh = await open(p, flags, mode);
          const origRead = fh.read.bind(fh);
          return new Proxy(fh, {
            get(target, prop, receiver) {
              if (prop === "read") {
                return async (...args: Parameters<typeof origRead>) => {
                  const res = await origRead(...args);
                  if (!mutated) {
                    mutated = true;
                    await writeFile(p, Buffer.concat([img, Buffer.alloc(16)]));
                  }
                  return res;
                };
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      },
    });
    const changedRes = await mutatingProvider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      }),
    );
    expect(changedRes.ok).toBe(false);
    if (!changedRes.ok) {
      expect(changedRes.error).toBeInstanceOf(AnalysisArtifactChangedError);
    }

    await provider.close();
    await mutatingProvider.close();
  });
});

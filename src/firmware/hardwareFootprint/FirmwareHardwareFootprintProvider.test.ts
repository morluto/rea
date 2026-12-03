import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  analysisRefusalRemediation,
  type AdjustableBudget,
} from "../../domain/analysisRefusal.js";
import { inspectFirmwareHardwareFootprintInputSchema } from "../../domain/firmware/firmwareHardwareFootprint.js";
import { buildUnknownStm32Dump } from "../../domain/firmware/firmwareHardwareFootprint.fixture.js";
import { FirmwareHardwareFootprintProvider } from "./FirmwareHardwareFootprintProvider.js";

const formattedRecovery = (projected: { readonly details?: unknown }): string =>
  analysisRefusalRemediation({
    kind: "adjustable_budget",
    operation: "inspect_firmware_hardware_footprint",
    budget: (projected.details as { readonly limit: AdjustableBudget }).limit,
  });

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

describe("FirmwareHardwareFootprintProvider", () => {
  it("returns typed resource, integrity, and cancellation failures", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-failures-");
    const fwPath = join(dir, "fw.bin");
    const img = buildUnknownStm32Dump();
    await writeFile(fwPath, img);

    const provider = new FirmwareHardwareFootprintProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    const tooSmallFile = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: fwPath,
        max_file_bytes: 32,
      }),
    );
    if (
      tooSmallFile.ok ||
      !(tooSmallFile.error instanceof AnalysisResourceConstraintError)
    ) {
      throw new Error("Expected max_file_bytes refusal");
    }
    const projFile = projectAnalysisError(tooSmallFile.error);
    expect(projFile.remediation.action).toBe(formattedRecovery(projFile));

    const tooManyApertures = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: fwPath,
        max_apertures: 1,
      }),
    );
    if (
      tooManyApertures.ok ||
      !(tooManyApertures.error instanceof AnalysisResourceConstraintError)
    ) {
      throw new Error("Expected max_apertures refusal");
    }

    const aborted = new AbortController();
    aborted.abort(new Error("stop triage"));
    const cancelledRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: fwPath }),
      { signal: aborted.signal },
    );
    expect(cancelledRes.ok).toBe(false);
    if (!cancelledRes.ok) {
      expect(cancelledRes.error).toBeInstanceOf(AnalysisCancelledError);
    }

    let mutated = false;
    const mutatingProvider = new FirmwareHardwareFootprintProvider({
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
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: fwPath }),
    );
    expect(changedRes.ok).toBe(false);
    if (!changedRes.ok) {
      expect(changedRes.error).toBeInstanceOf(AnalysisArtifactChangedError);
    }

    const badOffset = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: fwPath,
        scan_offset: 2,
      }),
    );
    expect(badOffset.ok).toBe(false);
    if (!badOffset.ok) {
      expect(badOffset.error).toBeInstanceOf(AnalysisInputError);
    }

    const shortPath = join(dir, "two.bin");
    await writeFile(shortPath, Buffer.from([1, 2]));
    const shortRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: shortPath,
        max_file_bytes: 64,
      }),
    );
    expect(shortRes.ok).toBe(false);
    if (!shortRes.ok) {
      expect(shortRes.error).toBeInstanceOf(AnalysisTargetFailureError);
    }

    // 2-mod-4 file length (6 bytes: 4-byte LUI a0(x10), 0x02004 + 2-byte C.LW a1(x11), 0(a0) = 0x410c)
    // must inspect the final 2-byte compressed instruction and report complete coverage!
    const rvcTailPath = join(dir, "rvc6.bin");
    const rvc6 = Buffer.alloc(6, 0);
    rvc6.writeUInt32LE(0x0200_4537, 0); // lui a0, 0x02004
    rvc6.writeUInt16LE(0x410c, 4); // c.lw a1, 0(a0)
    await writeFile(rvcTailPath, rvc6);
    const rvc6Res = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: rvcTailPath,
      }),
    );
    expect(rvc6Res.ok).toBe(true);
    if (rvc6Res.ok) {
      expect(rvc6Res.value.coverage).toEqual({
        status: "complete",
        examined_bytes: 6,
        available_from_offset_bytes: 6,
      });
      expect(rvc6Res.value.mmio_apertures[0]?.page_base_address).toBe(
        "0x2004000",
      );
    }

    await provider.close();
    await mutatingProvider.close();
  });
});

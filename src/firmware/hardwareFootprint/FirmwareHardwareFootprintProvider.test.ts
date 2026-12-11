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
import { runWithAnalysisOperationSnapshot } from "../../domain/analysisOperationSnapshot.js";
import {
  analysisRefusalRemediation,
  type AdjustableBudget,
} from "../../domain/analysisRefusal.js";
import { inspectFirmwareHardwareFootprintInputSchema } from "../../domain/firmware/firmwareHardwareFootprint.js";
import { buildUnknownStm32Dump } from "../../domain/firmware/firmwareHardwareFootprint.fixture.js";
import { inspectFirmwareHardwareFootprint } from "../../domain/firmware/firmwareHardwareFootprintParser.js";
import { inspectFirmwareMmioInputSchema } from "../../domain/firmware/firmwareMmio.js";
import { inspectFirmwareVectorTableInputSchema } from "../../domain/firmware/firmwareVectorTable.js";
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

    // Files exceeding the 64 MiB maximum preserve required_value so recovery recommends narrowing rather than raising max_file_bytes.
    const overMaxBytes = 70 * 1024 * 1024;
    const overMaxProvider = new FirmwareHardwareFootprintProvider({
      fileSystem: {
        lstat: async (p) => {
          const stat = await handleBackedLstat(p);
          return new Proxy(stat, {
            get(target, prop, receiver) {
              if (prop === "size") return BigInt(overMaxBytes);
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
        realpath,
        open: async (p, flags, mode) => {
          const fh = await open(p, flags, mode);
          const origStat = fh.stat.bind(fh);
          return new Proxy(fh, {
            get(target, prop, receiver) {
              if (prop === "stat") {
                return async (opts?: Parameters<typeof origStat>[0]) => {
                  const stat = await origStat(opts);
                  return new Proxy(stat, {
                    get(sTarget, sProp, sReceiver) {
                      if (sProp === "size") {
                        return opts?.bigint === true
                          ? BigInt(overMaxBytes)
                          : overMaxBytes;
                      }
                      const sVal = Reflect.get(sTarget, sProp, sReceiver);
                      return typeof sVal === "function"
                        ? sVal.bind(sTarget)
                        : sVal;
                    },
                  });
                };
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      },
    });
    const overMaxRes = await overMaxProvider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: fwPath }),
    );
    await overMaxProvider.close();
    if (
      overMaxRes.ok ||
      !(overMaxRes.error instanceof AnalysisResourceConstraintError)
    ) {
      throw new Error("Expected >64 MiB max_file_bytes refusal");
    }
    expect(overMaxRes.error.limit).toMatchObject({
      parameter: "max_file_bytes",
      required_value: overMaxBytes,
    });
    const projOverMax = projectAnalysisError(overMaxRes.error);
    expect(projOverMax.remediation.action).toBe(formattedRecovery(projOverMax));
    expect(projOverMax.remediation.action).toContain(
      "above the max_file_bytes maximum",
    );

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

    expect(
      inspectFirmwareHardwareFootprintInputSchema.safeParse({
        path: fwPath,
        scan_offset: 2,
      }).success,
    ).toBe(false);
    const badOffset = await provider.inspect({
      ...inspectFirmwareHardwareFootprintInputSchema.parse({ path: fwPath }),
      scan_offset: 2,
    });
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

describe("FirmwareHardwareFootprintProvider ISA & session setting regressions", () => {
  it("preserves RISC-V integer bases across FP instructions and reports exact 6-byte M68k coverage", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-v5-isa-");
    const provider = new FirmwareHardwareFootprintProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // 1) RISC-V FP instructions (flw, c.flwsp, c.flw, fadd.s) do not clear integer a0 (x10), whereas fmv.x.w does
    const rvFpPath = join(dir, "rv_fp.bin");
    const rvFp = Buffer.alloc(24, 0);
    rvFp.writeUInt32LE(0x1000_0537, 0); // lui a0(x10), 0x10000
    rvFp.writeUInt32LE(0x0001_2507, 4); // flw fa0(f10), 0(sp)
    rvFp.writeUInt16LE(0x6502, 8); // c.flwsp fa0(f10), 0(sp) [RV32FC]
    rvFp.writeUInt16LE(0x6188, 10); // c.flw fa0(f10), 0(a1) [RV32FC]
    rvFp.writeUInt32LE(0x00b5_0553, 12); // fadd.s fa0(f10), fa0, fa1
    rvFp.writeUInt32LE(0x0005_2023, 16); // sw zero, 0(a0) -> hits 0x10000000!
    rvFp.writeUInt32LE(0xe005_0553, 20); // fmv.x.w a0(x10), fa0 -> writes integer a0!
    const rvFpFull = Buffer.concat([
      rvFp,
      Buffer.from([0x23, 0x22, 0x05, 0x00]),
    ]);
    await writeFile(rvFpPath, rvFpFull);
    const rvFpRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: rvFpPath,
        architecture_hint: "riscv32",
      }),
    );
    expect(rvFpRes.ok).toBe(true);
    if (rvFpRes.ok) {
      expect(rvFpRes.value.mmio_apertures).toMatchObject([
        {
          page_base_address: "0x10000000",
          distinct_offsets: ["0x0"],
        },
      ]);
    }

    // 2) Complete 6-byte M68k `tst.l ($40001008).l` reports examined_bytes = 6 and status = "complete"
    const m68k6Path = join(dir, "m68k6.bin");
    await writeFile(
      m68k6Path,
      Buffer.from([0x4a, 0xb9, 0x40, 0x00, 0x10, 0x08]),
    );
    const m68k6Res = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: m68k6Path,
        architecture_hint: "m68k",
      }),
    );
    expect(m68k6Res.ok).toBe(true);
    if (m68k6Res.ok) {
      expect(m68k6Res.value.coverage).toEqual({
        status: "complete",
        examined_bytes: 6,
        available_from_offset_bytes: 6,
      });
      expect(m68k6Res.value.mmio_apertures[0]?.page_base_address).toBe(
        "0x40001000",
      );
    }
    await provider.close();
  });

  it("honors firmware.max_entries and firmware.max_representation_bytes session settings with per-call precedence", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-v5-settings-");
    const provider = new FirmwareHardwareFootprintProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });
    const stmPath = join(dir, "stm32.bin");
    await writeFile(stmPath, buildUnknownStm32Dump());

    const sessionApertureRefusal = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "firmware.max_entries": 1 } },
      () =>
        provider.inspect(
          inspectFirmwareHardwareFootprintInputSchema.parse({ path: stmPath }),
        ),
    );
    expect(sessionApertureRefusal.ok).toBe(false);
    if (!sessionApertureRefusal.ok) {
      expect(sessionApertureRefusal.error).toBeInstanceOf(
        AnalysisResourceConstraintError,
      );
      expect(
        (sessionApertureRefusal.error as AnalysisResourceConstraintError).limit,
      ).toMatchObject({
        setting: "firmware.max_entries",
        parameter: "max_apertures",
        effective_value: 1,
        source: "runtime",
      });
    }

    const explicitOverrideOk = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "firmware.max_entries": 1 } },
      () =>
        provider.inspect(
          inspectFirmwareHardwareFootprintInputSchema.parse({
            path: stmPath,
            max_apertures: 32,
          }),
        ),
    );
    expect(explicitOverrideOk.ok).toBe(true);

    const sessionRepRefusal = await runWithAnalysisOperationSnapshot(
      { revision: 2, overrides: { "firmware.max_representation_bytes": 1024 } },
      () =>
        provider.inspect(
          inspectFirmwareHardwareFootprintInputSchema.parse({ path: stmPath }),
        ),
    );
    expect(sessionRepRefusal.ok).toBe(false);
    if (!sessionRepRefusal.ok) {
      expect(
        (sessionRepRefusal.error as AnalysisResourceConstraintError).limit,
      ).toMatchObject({
        setting: "firmware.max_representation_bytes",
        parameter: "max_representation_bytes",
        effective_value: 1024,
        source: "runtime",
      });
    }

    await provider.close();
  });
});

describe("FirmwareHardwareFootprintProvider unhinted RV64 detection", () => {
  it("detects unhinted RV64 width-specific instructions and preserves both RV32/RV64 when width is ambiguous", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-v6-rv64-");
    const provider = new FirmwareHardwareFootprintProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // 1) RV64-only `addiw sp, sp, 0` without architecture_hint -> riscv64 with 0xffffffff80020000
    const rv64AddiwPath = join(dir, "rv64_addiw.bin");
    const rv64Addiw = Buffer.alloc(12, 0);
    rv64Addiw.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rv64Addiw.writeUInt32LE(0x0001_011b, 4); // addiw sp, sp, 0 (RV64-only OP-IMM-32)
    rv64Addiw.writeUInt32LE(0x3040_2573, 8); // csrr a0, mie
    await writeFile(rv64AddiwPath, rv64Addiw);

    const rv64Res = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: rv64AddiwPath,
      }),
    );
    expect(rv64Res.ok).toBe(true);
    if (rv64Res.ok) {
      expect(rv64Res.value.architecture_candidates).toEqual([
        expect.objectContaining({
          architecture: "riscv64",
          initial_stack_pointer: "0xffffffff80020000",
        }),
      ]);
    }

    // 2) RV64 stack prologue `lui sp, 0x80020; addiw sp, sp, -16; sd ra, 8(sp)` without CSR
    const rv64SdPath = join(dir, "rv64_sd.bin");
    const rv64Sd = Buffer.alloc(12, 0);
    rv64Sd.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rv64Sd.writeUInt32LE(0xff01_011b, 4); // addiw sp, sp, -16
    rv64Sd.writeUInt32LE(0x0011_3423, 8); // sd ra, 8(sp)
    await writeFile(rv64SdPath, rv64Sd);

    const rv64SdRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: rv64SdPath }),
    );
    expect(rv64SdRes.ok).toBe(true);
    if (rv64SdRes.ok) {
      expect(rv64SdRes.value.architecture_candidates[0]).toMatchObject({
        architecture: "riscv64",
        initial_stack_pointer: "0xffffffff8001fff0",
      });
    }

    // 3) Width-neutral `lui sp, 0x80020; addi sp, sp, 0; csrr a0, mie` preserves both riscv32 and riscv64
    const rvBothPath = join(dir, "rv_ambig.bin");
    const rvBoth = Buffer.alloc(12, 0);
    rvBoth.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rvBoth.writeUInt32LE(0x0001_0113, 4); // addi sp, sp, 0
    rvBoth.writeUInt32LE(0x3040_2573, 8); // csrr a0, mie
    await writeFile(rvBothPath, rvBoth);

    const rvBothRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: rvBothPath }),
    );
    expect(rvBothRes.ok).toBe(true);
    if (rvBothRes.ok) {
      expect(rvBothRes.value.architecture_candidates).toEqual([
        expect.objectContaining({
          architecture: "riscv32",
          initial_stack_pointer: "0x80020000",
        }),
        expect.objectContaining({
          architecture: "riscv64",
          initial_stack_pointer: "0xffffffff80020000",
        }),
      ]);
    }

    // 4) RV32-only `mstatush` (0x310) selects riscv32 only
    const rv32OnlyPath = join(dir, "rv32_mstatush.bin");
    const rv32Only = Buffer.alloc(8, 0);
    rv32Only.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rv32Only.writeUInt32LE(0x3100_2573, 4); // csrr a0, mstatush
    await writeFile(rv32OnlyPath, rv32Only);

    const rv32OnlyRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({ path: rv32OnlyPath }),
    );
    expect(rv32OnlyRes.ok).toBe(true);
    if (rv32OnlyRes.ok) {
      expect(rv32OnlyRes.value.architecture_candidates).toEqual([
        expect.objectContaining({
          architecture: "riscv32",
          initial_stack_pointer: "0x80020000",
        }),
      ]);
    }

    await provider.close();
  });
});

describe("FirmwareHardwareFootprintProvider M68k Scc and >32 MiB probes", () => {
  it("decodes M68k Scc absolute-long writes without TRAPcc confusion and includes max_file_bytes on >32 MiB probes", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-v7-m68k-");
    const provider = new FirmwareHardwareFootprintProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // 1) M68k `st ($40001008).l` (0x50f9 0x40001008) + `trapf.l #$4ab94000` (0x51fb 0x4ab94000)
    const m68kSccPath = join(dir, "m68k_scc.bin");
    await writeFile(
      m68kSccPath,
      Buffer.from([
        0x50, 0xf9, 0x40, 0x00, 0x10, 0x08, 0x51, 0xfb, 0x4a, 0xb9, 0x40, 0x00,
      ]),
    );
    const sccRes = await provider.inspect(
      inspectFirmwareHardwareFootprintInputSchema.parse({
        path: m68kSccPath,
        architecture_hint: "m68k",
      }),
    );
    expect(sccRes.ok).toBe(true);
    if (sccRes.ok) {
      expect(sccRes.value.coverage).toEqual({
        status: "complete",
        examined_bytes: 12,
        available_from_offset_bytes: 12,
      });
      expect(sccRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
        }),
      ]);
    }

    // 2) 40 MiB firmware image emits max_file_bytes on inspect_firmware_vector_table and inspect_firmware_mmio
    const fortyMiB = 40 * 1024 * 1024;
    const largeRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/large_stm32_40m.bin",
      artifactSha256: "f".repeat(64),
      artifactSizeBytes: fortyMiB,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: buildUnknownStm32Dump(),
      truncatedByScanBudget: true,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(largeRes.ok).toBe(true);
    if (largeRes.ok) {
      const vecProbe = largeRes.value.recommended_probes.find(
        (p) => p.operation === "inspect_firmware_vector_table",
      );
      const mmioProbe = largeRes.value.recommended_probes.find(
        (p) => p.operation === "inspect_firmware_mmio",
      );
      expect(vecProbe?.suggested_arguments.max_file_bytes).toBe(fortyMiB);
      expect(mmioProbe?.suggested_arguments.max_file_bytes).toBe(fortyMiB);
      const { detail: _detail, ...vecDomainArgs } =
        vecProbe?.suggested_arguments ?? {};
      expect(
        inspectFirmwareVectorTableInputSchema.safeParse(vecDomainArgs).success,
      ).toBe(true);
      expect(
        inspectFirmwareMmioInputSchema.safeParse(mmioProbe?.suggested_arguments)
          .success,
      ).toBe(true);
    }

    await provider.close();
  });
});

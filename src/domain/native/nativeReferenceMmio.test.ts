import { describe, expect, it } from "vitest";

import { classifySplitImmediateAddressRegion } from "../firmware/firmwareAddressRegions.js";
import {
  classifyLoadedConstant,
  EMPTY_SVD_PERIPHERAL_PROFILE,
} from "../firmware/firmwareLiteralPoolRegions.js";
import { mmioAttributionBasis } from "../firmware/firmwareMmio.js";
import { compactReference } from "./nativeInstruction.fixture.js";
import { nativeInstructionSchema } from "./nativeInstruction.js";
import {
  attributeNativeReferenceTarget,
  nativeReferenceMmioSchema,
} from "./nativeReferenceMmio.js";

describe("reference target attribution", () => {
  it.each([
    [
      "0x40021000",
      {
        region_kind: "cortex_m_peripheral",
        attribution_basis: "address_map_convention",
        architectural_block: null,
      },
    ],
    [
      "0x20000000",
      {
        region_kind: "cortex_m_sram",
        attribution_basis: "address_map_convention",
        architectural_block: null,
      },
    ],
    [
      "0x08000000",
      {
        region_kind: "other",
        attribution_basis: "unclassified",
        architectural_block: null,
      },
    ],
  ])("attributes %s from the architecture memory map", (target, expected) => {
    expect(attributeNativeReferenceTarget("cortex-m", target)).toEqual(
      expected,
    );
  });

  it("names the architectural block for the private peripheral bus", () => {
    const mmio = attributeNativeReferenceTarget("cortex-m", "0xe000e100");
    expect(mmio).toMatchObject({
      region_kind: "cortex_m_ppb_scs",
      attribution_basis: "architecture_manual",
    });
    expect(mmio?.architectural_block).toEqual(expect.any(String));
  });

  it("agrees with the firmware classifier for every region it reports", () => {
    for (const value of [
      0, 0x08000000, 0x1fffffff, 0x20000000, 0x3fffffff, 0x40000000, 0x40021000,
      0x5fffffff, 0x60000000, 0xe0000000, 0xe000e100, 0xe00fffff, 0xe0100000,
      0xffffffff,
    ]) {
      const direct = classifyLoadedConstant({
        value,
        isa: "arm-thumb",
        baseAddress: 0,
        fileBytes: 0,
        svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
      });
      expect(
        attributeNativeReferenceTarget("cortex-m", `0x${value.toString(16)}`),
      ).toEqual({
        region_kind: direct.regionKind,
        attribution_basis: mmioAttributionBasis(direct.regionKind, false),
        architectural_block: direct.architecturalBlock,
      });
    }
  });

  it.each([
    ["xtensa", "0x3ff00000", "esp_peripheral", "address_map_convention"],
    ["xtensa", "0x3ff80000", "esp_sram_rtc", "address_map_convention"],
    ["xtensa", "0x08000000", "other", "unclassified"],
    ["riscv32", "0x02000000", "architectural_mmio", "address_map_convention"],
    ["riscv32", "0x03000000", "other", "unclassified"],
    ["riscv64", "0x60000000", "architectural_mmio", "address_map_convention"],
    ["mips32le", "0xa0000000", "mips_kseg1_mmio", "architecture_manual"],
    ["mips32be", "0xbfc00000", "other", "unclassified"],
    ["mips32le", "0x80000000", "other", "unclassified"],
    ["ppc32be", "0xc3e00000", "architectural_mmio", "address_map_convention"],
    ["ppc32be", "0x10000000", "other", "unclassified"],
    ["arm64", "0x08000000", "architectural_mmio", "address_map_convention"],
    ["arm64", "0xf0000000", "architectural_mmio", "address_map_convention"],
    ["arm64", "0x40000000", "other", "unclassified"],
    ["arm64", "0x100000000", "other", "unclassified"],
  ] as const)(
    "attributes %s target %s as %s/%s",
    (processor, target, regionKind, basis) => {
      expect(attributeNativeReferenceTarget(processor, target)).toEqual({
        region_kind: regionKind,
        attribution_basis: basis,
        architectural_block: null,
      });
    },
  );

  it.each([
    [
      "riscv32",
      "riscv32",
      [0n, 0x02000000n, 0x03000000n, 0x60000000n, 0x60100000n, 0xffffffffn],
    ],
    ["riscv64", "riscv64", [0x02000000n, 0x100000000n, 0xffffffffffffffffn]],
    [
      "mips32le",
      "mips32le",
      [0x80000000n, 0xa0000000n, 0xbfbfffffn, 0xbfc00000n, 0xffffffffn],
    ],
    [
      "mips32be",
      "mips32be",
      [0x80000000n, 0xa0000000n, 0xbfbfffffn, 0xbfc00000n, 0xffffffffn],
    ],
    [
      "ppc32be",
      "ppc32be",
      [
        0xc3dfffffn,
        0xc3e00000n,
        0xc3ffffffn,
        0xe0000000n,
        0xffefffffn,
        0xfff00000n,
        0xffffffffn,
      ],
    ],
    [
      "arm64",
      "arm64",
      [
        0x07ffffffn,
        0x08000000n,
        0x3fffffffn,
        0x40000000n,
        0xefffffffn,
        0xf0000000n,
        0xffffffffn,
        0x100000000n,
        0xffffffffffffffffn,
      ],
    ],
  ] as const)(
    "agrees with the split-immediate classifier for %s",
    (processor, architecture, values) => {
      for (const value of values) {
        const direct = classifySplitImmediateAddressRegion(
          architecture,
          value,
          { hasSvdMatch: false, imageStart: 0n, imageEnd: 0n },
        );
        expect(
          attributeNativeReferenceTarget(processor, `0x${value.toString(16)}`),
        ).toEqual({
          region_kind: direct,
          attribution_basis: mmioAttributionBasis(direct, false),
          architectural_block: null,
        });
      }
    },
  );

  it("agrees with the literal-pool classifier for Xtensa", () => {
    for (const value of [
      0, 0x3ff00000, 0x3ff7ffff, 0x3ff80000, 0x600fffff, 0x60100000, 0xffffffff,
    ]) {
      const direct = classifyLoadedConstant({
        value,
        isa: "xtensa",
        baseAddress: 0,
        fileBytes: 0,
        svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
      });
      expect(
        attributeNativeReferenceTarget("xtensa", `0x${value.toString(16)}`),
      ).toEqual({
        region_kind: direct.regionKind,
        attribution_basis: mmioAttributionBasis(direct.regionKind, false),
        architectural_block: direct.architecturalBlock,
      });
    }
  });

  it("omits attribution when the processor is unsupported", () => {
    expect(
      attributeNativeReferenceTarget(undefined, "0x40021000"),
    ).toBeUndefined();
  });

  it.each([
    "register:0x40021000",
    "ram:0x40021000",
    "0x100000000",
    "not-an-address",
  ])("omits attribution for %s", (target) => {
    expect(attributeNativeReferenceTarget("cortex-m", target)).toBeUndefined();
  });

  it("keeps the last 32-bit address and rejects the first one above it", () => {
    expect(
      attributeNativeReferenceTarget("cortex-m", "0xffffffff"),
    ).toMatchObject({
      region_kind: "other",
    });
    expect(
      attributeNativeReferenceTarget("cortex-m", "0x100000000"),
    ).toBeUndefined();
  });

  it("keeps 64-bit targets for 64-bit processors and rejects them for 32-bit ones", () => {
    expect(
      attributeNativeReferenceTarget("arm64", "0xffffffffffffffff"),
    ).toMatchObject({ region_kind: "other" });
    expect(
      attributeNativeReferenceTarget("riscv64", "0x100000000"),
    ).toMatchObject({ region_kind: "other" });
    expect(
      attributeNativeReferenceTarget("mips32le", "0x100000000"),
    ).toBeUndefined();
  });
});

describe("native reference mmio schema", () => {
  it("accepts the attribution shape and rejects extra or empty fields", () => {
    const valid = {
      region_kind: "cortex_m_peripheral",
      attribution_basis: "address_map_convention",
      architectural_block: null,
    };
    expect(nativeReferenceMmioSchema.safeParse(valid).success).toBe(true);
    expect(
      nativeReferenceMmioSchema.safeParse({ ...valid, peripheral_name: "RCC" })
        .success,
    ).toBe(false);
    expect(
      nativeReferenceMmioSchema.safeParse({
        ...valid,
        architectural_block: "",
      }).success,
    ).toBe(false);
  });

  it("is optional on a native instruction reference", () => {
    const instruction = {
      address: "0x08000000",
      status: "decoded",
      procedure: null,
      architecture: "ARM:LE:32:Cortex",
      mode: "default",
      bytes: null,
      length: 2,
      mnemonic: "ldr",
      raw_disassembly: "ldr r0,[0x40021000]",
      operands: [],
      flow: {
        kind: "fallthrough",
        conditional: false,
        computed: false,
        direct_destinations: [],
      },
      limitations: [],
    };
    const mmio = {
      region_kind: "cortex_m_peripheral",
      attribution_basis: "address_map_convention",
      architectural_block: null,
    };
    const without = { ...instruction, references: [compactReference()] };
    const withMmio = {
      ...instruction,
      references: [{ ...compactReference(), mmio }],
    };
    expect(nativeInstructionSchema.safeParse(without).success).toBe(true);
    expect(nativeInstructionSchema.safeParse(withMmio).success).toBe(true);
    expect(
      nativeInstructionSchema.safeParse({
        ...instruction,
        references: [{ ...compactReference(), mmio: { region_kind: "bogus" } }],
      }).success,
    ).toBe(false);
  });
});

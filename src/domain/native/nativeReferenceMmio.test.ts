import { describe, expect, it } from "vitest";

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

describe("Cortex-M reference target attribution", () => {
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
    expect(attributeNativeReferenceTarget("ARM:LE:32:Cortex", target)).toEqual(
      expected,
    );
  });

  it("names the architectural block for the private peripheral bus", () => {
    const mmio = attributeNativeReferenceTarget(
      "ARM:LE:32:Cortex",
      "0xe000e100",
    );
    expect(mmio).toMatchObject({
      region_kind: "cortex_m_ppb_scs",
      attribution_basis: "architecture_manual",
    });
    expect(mmio?.architectural_block).toEqual(expect.any(String));
  });

  it("agrees with the firmware classifier for every region it reports", () => {
    for (const language of [
      "ARM:LE:32:Cortex",
      "ARM:BE:32:Cortex",
      "ARM:LE:32:v8-m",
      "ARM:BE:32:v8-m",
    ])
      for (const value of [
        0, 0x08000000, 0x1fffffff, 0x20000000, 0x3fffffff, 0x40000000,
        0x40021000, 0x5fffffff, 0x60000000, 0xe0000000, 0xe000e100, 0xe00fffff,
        0xe0100000, 0xffffffff,
      ]) {
        const direct = classifyLoadedConstant({
          value,
          isa: "arm-thumb",
          baseAddress: 0,
          fileBytes: 0,
          svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
        });
        expect(
          attributeNativeReferenceTarget(language, `0x${value.toString(16)}`),
        ).toEqual({
          region_kind: direct.regionKind,
          attribution_basis: mmioAttributionBasis(direct.regionKind, false),
          architectural_block: direct.architecturalBlock,
        });
      }
  });

  it.each([
    ["ARM:LE:32:v8", "0x40021000"],
    ["ARM:LE:32:v7", "0x40021000"],
    ["ARM:LE:64:v8A", "0x40021000"],
    ["x86:LE:32:default", "0x40021000"],
    ["", "0x40021000"],
    ["ARM:LE:32:Cortex", "register:0x40021000"],
    ["ARM:LE:32:Cortex", "ram:0x40021000"],
    ["ARM:LE:32:Cortex", "0x100000000"],
    ["ARM:LE:32:Cortex", "not-an-address"],
  ])("omits attribution for %s at %s", (language, target) => {
    expect(attributeNativeReferenceTarget(language, target)).toBeUndefined();
  });

  it("keeps the last 32-bit address and rejects the first one above it", () => {
    expect(
      attributeNativeReferenceTarget("ARM:LE:32:Cortex", "0xffffffff"),
    ).toMatchObject({ region_kind: "other" });
    expect(
      attributeNativeReferenceTarget("ARM:LE:32:Cortex", "0x100000000"),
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

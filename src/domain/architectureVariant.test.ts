import { describe, expect, it } from "vitest";

import { stating } from "../../tests/support/statingFacts.js";
import {
  ARCHITECTURE_VARIANT_NAMES,
  ARCHITECTURE_VARIANTS,
  ARM_M_PROFILE_VARIANT_NAMES,
  RAW_ENTRY_ISA_MODES,
  architectureVariantRow,
  architectureVariantSchema,
} from "./architectureVariant.js";
import { firmwareVectorArchitectureSchema } from "./firmware/firmwareVectorTable.js";
import { nativeSegmentsLoadImageSchema } from "./native/nativeLoadImage.js";
import {
  binaryArchitectureSchema,
  rawBinarySelectionError,
} from "./rawBinary.js";

describe.each(ARCHITECTURE_VARIANT_NAMES)("architecture variant %s", (name) => {
  const row = ARCHITECTURE_VARIANTS[name];

  it("names a raw-binary family and a known entry instruction set", () => {
    expect(binaryArchitectureSchema.options).toContain(row.architecture);
    const isaMode = "isaMode" in row ? row.isaMode : undefined;
    if (row.architecture === "arm")
      expect(RAW_ENTRY_ISA_MODES).toContain(isaMode);
    else expect(isaMode).toBeUndefined();
    expect(architectureVariantRow(name)).toEqual({ name, ...row });
  });

  it.each(binaryArchitectureSchema.options)(
    "pairs only with its own family, not %s otherwise",
    (architecture) => {
      expect(
        rawBinarySelectionError({
          format: "raw-binary",
          architecture,
          entryPoint: "0x8000000",
          baseAddress: "0x8000000",
          architectureVariant: name,
        }),
      ).toEqual(
        architecture === row.architecture
          ? undefined
          : {
              field: "architecture_variant",
              message: stating(name, row.architecture),
            },
      );
    },
  );

  it("requires a base, which lets the entry be omitted", () => {
    const selection = {
      format: "raw-binary",
      architecture: row.architecture,
      architectureVariant: name,
    } as const;
    expect(
      rawBinarySelectionError({ ...selection, baseAddress: "0x8000000" }),
    ).toBeUndefined();
    for (const unbased of [
      selection,
      { ...selection, entryPoint: "0x8000000" },
    ])
      expect(rawBinarySelectionError(unbased)).toEqual({
        field: "base_address",
        message: stating("architecture_variant", "base_address"),
      });
  });
});

describe("ARM M-profile variant subset", () => {
  it("lists exactly the ARM rows, which the firmware vector-table tool reads", () => {
    expect(ARM_M_PROFILE_VARIANT_NAMES).toEqual(
      ARCHITECTURE_VARIANT_NAMES.filter(
        (name) => ARCHITECTURE_VARIANTS[name].architecture === "arm",
      ),
    );
    for (const name of ARCHITECTURE_VARIANT_NAMES)
      expect(firmwareVectorArchitectureSchema.safeParse(name).success).toBe(
        ARCHITECTURE_VARIANTS[name].architecture === "arm",
      );
  });
});

describe("architecture variant vocabulary", () => {
  it.each(["cortex-m", "ARMv7-M", "armv7m", "armv8-m", "armv8.1m.main", ""])(
    "accepts no spelling outside the table: %j",
    (spelling) => {
      expect(architectureVariantSchema.safeParse(spelling).success).toBe(false);
      expect(architectureVariantRow(spelling)).toBeUndefined();
    },
  );
});

describe("persisted architecture variant names", () => {
  it.each([
    "armv6-m",
    "armv7-m",
    "armv7e-m",
    "armv8-m.base",
    "armv8-m.main",
    "armv8.1-m.main",
  ])("keeps %s readable in segments Evidence", (name) => {
    expect(
      nativeSegmentsLoadImageSchema.shape.architecture_variant.safeParse(name)
        .success,
    ).toBe(true);
  });
});

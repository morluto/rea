import { describe, expect, it } from "vitest";

import { parseIntelHexProgramSelection } from "../domain/rawBinary.js";
import {
  openBinaryInputSchema,
  openBinaryLoadSelection,
  openBinaryTargetSelection,
} from "./sessionLifecycleInputs.js";

describe("open_binary raw-binary input contract", () => {
  it("accepts header detection without architecture", () => {
    expect(
      openBinaryInputSchema.safeParse({ path: "/tmp/fixture.bin" }).success,
    ).toBe(true);
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/legacy.com",
        format: "dos-com",
      }).success,
    ).toBe(true);
  });
  it.each(["raw", "elf"])("rejects %s as an explicit format hint", (format) => {
    expect(
      openBinaryInputSchema.safeParse({ path: "/tmp/fixture.bin", format })
        .success,
    ).toBe(false);
  });
  it("accepts raw-binary with architecture and entry", () => {
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/ecu.bin",
        format: "raw-binary",
        architecture: "arm",
        entry_point: "0x8000000",
      }).success,
    ).toBe(true);
  });
  it("rejects raw-binary without architecture or entry", () => {
    const parsed = openBinaryInputSchema.safeParse({
      path: "/tmp/ecu.bin",
      format: "raw-binary",
    });
    expect(parsed.success).toBe(false);
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/ecu.bin",
        format: "raw-binary",
        architecture: "arm",
      }).success,
    ).toBe(false);
  });
  it("rejects architecture without format=raw-binary", () => {
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/ecu.bin",
        architecture: "arm",
        entry_point: "0x8000000",
      }).success,
    ).toBe(false);
  });
  it("accepts absolute dsym_path without format and rejects relative or explicit-format pairings", () => {
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/app",
        dsym_path: "/tmp/app.dSYM",
      }).success,
    ).toBe(true);
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/app",
        dsym_path: "rel/app.dSYM",
      }).success,
    ).toBe(false);
    for (const explicitInput of [
      {
        path: "/tmp/ecu.bin",
        format: "raw-binary",
        architecture: "arm",
        entry_point: "0x8000000",
        dsym_path: "/tmp/app.dSYM",
      },
      {
        path: "/tmp/program.com",
        format: "dos-com",
        dsym_path: "/tmp/app.dSYM",
      },
      {
        path: "/tmp/boot.dol",
        format: "gamecube-dol",
        dsym_path: "/tmp/app.dSYM",
      },
      {
        path: "/tmp/flash.bin",
        format: "esp-flash-image",
        dsym_path: "/tmp/app.dSYM",
      },
    ]) {
      expect(openBinaryInputSchema.safeParse(explicitInput)).toMatchObject({
        success: false,
        error: {
          issues: [
            expect.objectContaining({
              path: ["dsym_path"],
              message: expect.stringContaining("detected Mach-O"),
            }),
          ],
        },
      });
    }
    expect(
      openBinaryInputSchema.safeParse({
        path: "/tmp/ecu.bin",
        format: "raw-binary",
        dsym_path: "/tmp/app.dSYM",
      }),
    ).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["dsym_path"],
            message: expect.stringContaining("detected Mach-O"),
          }),
          expect.objectContaining({
            path: ["architecture"],
          }),
        ]),
      },
    });
  });
  it("forwards dsym_path to target selection only when provided", () => {
    expect(openBinaryTargetSelection({})).toEqual({ loadSelection: {} });
    expect(openBinaryTargetSelection({ dsym_path: "/tmp/app.dSYM" })).toEqual({
      loadSelection: {},
      dsymPath: "/tmp/app.dSYM",
    });
  });
});

describe("open_binary load input pairing", () => {
  const issuePath = (input: Record<string, unknown>) => {
    const parsed = openBinaryInputSchema.safeParse({
      path: "/tmp/ecu.bin",
      ...input,
    });
    return parsed.success ? undefined : parsed.error.issues[0]?.path;
  };
  it.each([
    [{ format: "raw-binary" }, "architecture"],
    [{ format: "raw-binary", architecture: "arm" }, "entry_point"],
    [{ architecture: "arm", entry_point: "0x8000000" }, "architecture"],
    [{ entry_point: "0x8000000" }, "entry_point"],
    [{ format: "dos-com", architecture: "x86" }, "architecture"],
    [{ format: "gamecube-dol", architecture: "x86" }, "architecture"],
  ])("keeps the path of the legacy pairing issue %j", (input, field) => {
    expect(issuePath(input)).toEqual([field]);
  });
  it.each([
    [{ base_address: "0x8000000" }, "base_address"],
    [
      { format: "dos-com", architecture_variant: "armv7-m" },
      "architecture_variant",
    ],
    [
      { format: "gamecube-dol", vector_table_address: "0x0" },
      "vector_table_address",
    ],
    [
      {
        format: "raw-binary",
        architecture: "x86",
        architecture_variant: "armv7-m",
        entry_point: "0x1000",
      },
      "architecture_variant",
    ],
    [
      {
        format: "raw-binary",
        architecture: "arm",
        architecture_variant: "armv7-m",
        base_address: "0x8000000",
        entry_point: "0x8000000",
        vector_table_address: "0x8000000",
      },
      "vector_table_address",
    ],
    [
      {
        format: "raw-binary",
        architecture: "arm",
        architecture_variant: "armv7-m",
      },
      "base_address",
    ],
    [
      {
        format: "raw-binary",
        architecture: "arm",
        architecture_variant: "armv7-m",
        entry_point: "0x8000000",
      },
      "base_address",
    ],
    [
      { format: "raw-binary", architecture: "arm", base_address: "0x8000000" },
      "base_address",
    ],
    [
      {
        format: "raw-binary",
        architecture: "x86",
        base_address: "0x7c00",
        entry_point: "0x7c00",
      },
      "base_address",
    ],
  ])("names the input to correct for %j", (input, field) => {
    expect(issuePath(input)).toEqual([field]);
  });
  it("lets an M-profile variant with a base omit entry_point", () => {
    expect(
      issuePath({
        format: "raw-binary",
        architecture: "arm",
        architecture_variant: "armv7-m",
        base_address: "0x08000000",
      }),
    ).toBeUndefined();
  });
});

describe("open_binary Intel HEX program selection", () => {
  const selected = {
    path: "/tmp/firmware.hex",
    format: "intel-hex-program",
    architecture: "arm",
    architecture_variant: "armv7-m",
    vector_table_address: "0x08000A80",
  } as const;

  it("keeps an unhinted Intel HEX path admissible for detection", () => {
    expect(openBinaryInputSchema.parse({ path: selected.path })).toEqual({
      path: selected.path,
    });
  });

  it.each([
    ["0x0", 0],
    ["0x08000A80", 0x0800_0a80],
    ["0xffffff80", 0xffff_ff80],
  ])("passes the selected table %s to program admission", (text, address) => {
    const input = openBinaryInputSchema.parse({
      ...selected,
      vector_table_address: text,
    });
    expect(input.vector_table_address).toBe(text);
    expect(
      parseIntelHexProgramSelection(openBinaryLoadSelection(input)),
    ).toEqual({
      ok: true,
      value: { variant: "armv7-m", vectorAddress: address },
    });
  });

  it.each([
    [{ format: undefined }, "architecture"],
    [{ architecture: undefined }, "architecture"],
    [{ architecture: "x86" }, "architecture"],
    [{ architecture_variant: undefined }, "architecture_variant"],
    [{ architecture_variant: "cortex-m" }, "architecture_variant"],
    [{ vector_table_address: undefined }, "vector_table_address"],
    [{ vector_table_address: "0x08000a81" }, "vector_table_address"],
    [{ vector_table_address: "0x100000000" }, "vector_table_address"],
    [{ vector_table_address: "08000a80" }, "vector_table_address"],
    [{ base_address: "0x08000000" }, "base_address"],
    [{ entry_point: "0x08000a90" }, "entry_point"],
    [{ flash_offset: "0x0" }, "flash_offset"],
    [{ partition_table_offset: "0x8000" }, "partition_table_offset"],
  ])("rejects %j and names the field to correct", (overrides, field) => {
    const result = openBinaryInputSchema.safeParse({
      ...selected,
      ...overrides,
    });
    expect(
      result.success ? [] : result.error.issues.map(({ path }) => path),
    ).toContainEqual([field]);
  });
});

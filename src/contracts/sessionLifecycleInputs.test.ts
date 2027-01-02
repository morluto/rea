import { describe, expect, it } from "vitest";

import {
  openBinaryInputSchema,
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
    const dsymIssue = expect.objectContaining({
      path: ["dsym_path"],
      message: expect.stringContaining("detected Mach-O"),
    });
    const target = { path: "/tmp/app", dsym_path: "/tmp/app.dSYM" };
    for (const selection of [
      { format: "raw-binary", architecture: "arm", entry_point: "0x8000000" },
      { format: "dos-com" },
      { format: "gamecube-dol" },
      { format: "esp-flash-image" },
    ]) {
      expect(
        openBinaryInputSchema.safeParse({ ...target, ...selection }),
        selection.format,
      ).toMatchObject({
        success: false,
        error: { issues: [dsymIssue] },
      });
    }
    expect(
      openBinaryInputSchema.safeParse({ ...target, format: "raw-binary" }),
    ).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([
          dsymIssue,
          expect.objectContaining({ path: ["architecture"] }),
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

describe("open_binary ESP flash address spelling", () => {
  const input = {
    path: "/tmp/dump.bin",
    format: "esp-flash-image",
  };

  it.each([
    ["0x1000", "0x8000"],
    ["0X1000", "0x8000"],
    ["0x1000", "0X8000"],
    ["0X1000", "0X8000"],
  ])(
    "reads flash offset %s and partition table offset %s",
    (flash_offset, partition_table_offset) => {
      const selection = openBinaryTargetSelection(
        openBinaryInputSchema.parse({
          ...input,
          flash_offset,
          partition_table_offset,
        }),
      );
      expect(selection).toMatchObject({
        espFlash: { flashOffset: 0x1000, partitionTableOffset: 0x8000 },
      });
    },
  );

  it.each(["0x", "0X", "0x100000000", "0X100000000", "0x1G", "0X1G", "1000"])(
    "refuses the malformed flash address %j",
    (address) => {
      for (const field of ["flash_offset", "partition_table_offset"]) {
        const result = openBinaryInputSchema.safeParse({
          ...input,
          [field]: address,
        });
        expect(result).toMatchObject({
          success: false,
          error: {
            issues: expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: expect.stringContaining("hexadecimal flash address"),
              }),
            ]),
          },
        });
      }
    },
  );
});

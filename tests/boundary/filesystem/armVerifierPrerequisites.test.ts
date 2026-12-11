import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  hasArmAttributes,
  removeArmAttributes,
} from "../../../scripts/lib/arm-objcopy.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

/** A valid section table with one SHT_ARM_ATTRIBUTES section. */
const armAttributesElf = (
  sectionType = 0x70000003,
  { extended = false, wide = false, big = false } = {},
): Buffer => {
  const count = extended ? 0xff00 : 2;
  const stride = wide ? 64 : 40;
  const bytes = Buffer.alloc(64 + count * stride);
  const u16 = (value: number, offset: number) =>
    big
      ? bytes.writeUInt16BE(value, offset)
      : bytes.writeUInt16LE(value, offset);
  const u32 = (value: number, offset: number) =>
    big
      ? bytes.writeUInt32BE(value, offset)
      : bytes.writeUInt32LE(value, offset);
  const word = (value: number, offset: number) => {
    if (!wide) return u32(value, offset);
    return big
      ? bytes.writeBigUInt64BE(BigInt(value), offset)
      : bytes.writeBigUInt64LE(BigInt(value), offset);
  };
  bytes.write("\u007fELF", 0, "ascii");
  bytes[4] = wide ? 2 : 1;
  bytes[5] = big ? 2 : 1;
  bytes[6] = 1;
  u32(1, 20); // e_version
  u16(wide ? 64 : 52, wide ? 52 : 40); // e_ehsize
  u16(stride, wide ? 58 : 46); // e_shentsize
  u16(extended ? 0 : count, wide ? 60 : 48); // e_shnum
  word(64, wide ? 40 : 32); // e_shoff
  // Extended numbering stores the count in the inactive section zero.
  if (extended) word(count, 64 + (wide ? 32 : 20));
  u32(sectionType, 64 + stride + 4);
  return bytes;
};

const createFile = async (name: string, sectionType?: number) => {
  const directory = await createTestTempDirectory("rea-arm-objcopy-");
  const path = join(directory, name);
  await writeFile(path, armAttributesElf(sectionType));
  return path;
};

describe("ARM verifier objcopy prerequisite", () => {
  it("selects the first candidate whose strip removes the section", async () => {
    const attempts: string[] = [];
    const path = await createFile("capable.elf");
    const selected = await removeArmAttributes(
      ["missing-objcopy", "silent-objcopy", "working-objcopy"],
      async (command, args) => {
        attempts.push(command);
        if (command === "missing-objcopy") throw new Error("not found");
        if (command === "silent-objcopy") return undefined;
        // A working strip neutralizes the section header in place.
        const bytes = armAttributesElf();
        bytes.writeUInt32LE(0, 64 + 40 + 4);
        await writeFile(args.at(-1) ?? "", bytes);
      },
      path,
    );

    // A tool that answers but leaves the section in place is not selected.
    expect(selected.tool).toBe("working-objcopy");
    expect(attempts).toEqual([
      "missing-objcopy",
      "silent-objcopy",
      "working-objcopy",
    ]);
    expect(selected.failures).toEqual([
      "missing-objcopy: not found",
      "silent-objcopy: section still present",
    ]);
    await expect(hasArmAttributes(path)).resolves.toBe(false);
  });

  it("falls back to the built-in neutralizer when no candidate can", async () => {
    const path = await createFile("fallback.elf");
    const result = await removeArmAttributes(
      ["missing-objcopy"],
      async () => {
        throw new Error("not found");
      },
      path,
    );

    expect(result.tool).toBe("builtin-elf-neutralizer");
    expect(result.failures).toEqual(["missing-objcopy: not found"]);
    await expect(hasArmAttributes(path)).resolves.toBe(false);
  });

  it("surfaces a caller-selected objcopy failure instead of falling back", async () => {
    const path = await createFile("selected.elf");
    await expect(
      removeArmAttributes(
        ["selected-objcopy"],
        async () => {
          throw new Error("cannot read ARM input");
        },
        path,
        { fallback: false },
      ),
    ).rejects.toThrow("selected-objcopy: cannot read ARM input");
    await expect(hasArmAttributes(path)).resolves.toBe(true);
  });

  it("reads a big-endian ELF64 section table in the file's byte order", async () => {
    const bytes = armAttributesElf(0x70000003, { wide: true, big: true });
    const directory = await createTestTempDirectory("rea-arm-objcopy-");
    const path = join(directory, "elf64be.elf");
    await writeFile(path, bytes);
    await expect(hasArmAttributes(path)).resolves.toBe(true);
  });

  it.each([
    { label: "ELF32 little-endian", wide: false, big: false },
    { label: "ELF64 big-endian", wide: true, big: true },
  ])("checks extended section counts for $label", async ({ wide, big }) => {
    const bytes = armAttributesElf(0x70000003, { extended: true, wide, big });
    const directory = await createTestTempDirectory("rea-arm-objcopy-");
    const path = join(directory, "extended.elf");
    await writeFile(path, bytes);
    await expect(hasArmAttributes(path)).resolves.toBe(true);
    await expect(
      removeArmAttributes(["no-op-objcopy"], async () => undefined, path, {
        fallback: false,
      }),
    ).rejects.toThrow("section still present");
    const result = await removeArmAttributes([], async () => undefined, path);
    expect(result.tool).toBe("builtin-elf-neutralizer");
    await expect(hasArmAttributes(path)).resolves.toBe(false);
  });

  it("reports a truncated table instead of proving attributes absent", async () => {
    const directory = await createTestTempDirectory("rea-arm-objcopy-");
    const path = join(directory, "truncated.elf");
    await writeFile(path, armAttributesElf().subarray(0, -1));
    await expect(hasArmAttributes(path)).rejects.toThrow(/truncated ELF/u);
    await expect(
      removeArmAttributes(["no-op-objcopy"], async () => undefined, path, {
        fallback: false,
      }),
    ).rejects.toThrow(/truncated ELF/u);
  });

  it("reports when the variant has no attributes section to remove", async () => {
    const path = await createFile("plain.elf", 1);
    await expect(
      removeArmAttributes(
        ["missing-objcopy"],
        async () => {
          throw new Error("not found");
        },
        path,
      ),
    ).rejects.toThrow("has no SHT_ARM_ATTRIBUTES section to remove");
  });
});

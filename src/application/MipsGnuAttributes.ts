import { BinaryReader } from "../domain/binaryContainer.js";
import { readElfAttributeUleb } from "../domain/elfAttributeUleb.js";
import type { MipsGnuAttributes } from "../domain/binaryTargetTypes.js";
import { err, ok, type Result } from "../domain/result.js";

const FORMAT_VERSION = 0x41;
const TAG_FILE = 1;
const TAG_GNU_MIPS_ABI_FP = 4;
const TAG_GNU_MIPS_ABI_MSA = 8;

export const parseMipsGnuAttributes = (
  bytes: Buffer,
  littleEndian: boolean,
): Result<MipsGnuAttributes, string> => {
  if (bytes.length === 0 || bytes[0] !== FORMAT_VERSION)
    return err("unsupported MIPS GNU attribute section format version");

  const reader = new BinaryReader(bytes, littleEndian, "mips-gnu-attributes");

  let fpAbi: number | null = null;
  let msa: number | null = null;
  let vendorSeen = false;
  let position = 1;
  while (position < bytes.length) {
    if (bytes.length - position < 4)
      return err(
        `truncated MIPS GNU attribute subsection length at byte offset ${String(position)}: ${String(bytes.length - position)} byte(s) available, 4 required`,
      );
    const length = reader.u32(position);
    if (length < 4)
      return err(
        `MIPS GNU attribute subsection length at byte offset ${String(position)} declares ${String(length)} bytes, below the 4-byte minimum`,
      );
    if (length > bytes.length - position)
      return err(
        `MIPS GNU attribute subsection length does not fit the section: the subsection at byte offset ${String(position)} declares ${String(length)} bytes but only ${String(bytes.length - position)} bytes remain`,
      );
    const end = position + length;
    const vendorEnd = bytes.subarray(0, end).indexOf(0, position + 4);
    if (vendorEnd < 0)
      return err("unterminated MIPS GNU attribute vendor name");
    if (bytes.toString("latin1", position + 4, vendorEnd) !== "gnu")
      return err(
        "MIPS ELF declares non-GNU vendor attributes that REA does not inspect",
      );
    if (vendorSeen)
      return err("duplicate MIPS GNU attribute vendor subsections");
    vendorSeen = true;

    let cursor = vendorEnd + 1;
    while (cursor < end) {
      const scopeStart = cursor;
      const scope = readElfAttributeUleb(bytes, cursor, end);
      if (scope === undefined)
        return err("malformed MIPS GNU attribute scope tag");
      if (scope.value !== TAG_FILE)
        return err(
          "MIPS GNU attributes scoped to sections or symbols are not inspected by REA",
        );
      if (end - scope.next < 4)
        return err(
          `truncated MIPS GNU attribute scope length at byte offset ${String(scope.next)}: ${String(end - scope.next)} byte(s) available, 4 required`,
        );
      const scopeLength = reader.u32(scope.next);
      const minimumScopeLength = scope.next + 4 - scopeStart;
      if (scopeLength < minimumScopeLength)
        return err(
          `MIPS GNU attribute scope length at byte offset ${String(scopeStart)} declares ${String(scopeLength)} bytes, below the ${String(minimumScopeLength)}-byte minimum`,
        );
      if (scopeLength > end - scopeStart)
        return err(
          `MIPS GNU attribute scope length does not fit its subsection: the scope at byte offset ${String(scopeStart)} declares ${String(scopeLength)} bytes but only ${String(end - scopeStart)} bytes remain`,
        );
      const scopeEnd = scopeStart + scopeLength;
      cursor = scope.next + 4;
      while (cursor < scopeEnd) {
        const tag = readElfAttributeUleb(bytes, cursor, scopeEnd);
        if (tag === undefined) return err("malformed MIPS GNU attribute tag");
        if (
          tag.value !== TAG_GNU_MIPS_ABI_FP &&
          tag.value !== TAG_GNU_MIPS_ABI_MSA
        )
          return err(
            `MIPS ELF declares GNU attribute tag ${tag.value}, which REA does not inspect`,
          );
        const value = readElfAttributeUleb(bytes, tag.next, scopeEnd);
        if (value === undefined)
          return err("malformed MIPS GNU attribute value");
        if (tag.value === TAG_GNU_MIPS_ABI_FP) {
          if (fpAbi !== null)
            return err("duplicate MIPS GNU floating-point ABI attributes");
          fpAbi = value.value;
        } else {
          if (msa !== null) return err("duplicate MIPS GNU MSA ABI attributes");
          msa = value.value;
        }
        cursor = value.next;
      }
      cursor = scopeEnd;
    }
    position = end;
  }
  return ok({ fpAbi, msa });
};

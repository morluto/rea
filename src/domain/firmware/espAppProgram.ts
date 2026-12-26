import { createHash } from "node:crypto";

import { err, ok, type Result } from "../result.js";
import type { EspAppMapping } from "./espAppMapping.js";
import type { EspFlashRead } from "./espFlashLocation.js";

export type EspAppProgram = Omit<EspAppMapping, "ranges"> & {
  readonly ranges: readonly (EspAppMapping["ranges"][number] & {
    readonly sha256: string;
  })[];
};

export const readEspAppProgram = async (
  mapping: EspAppMapping,
  read: EspFlashRead,
): Promise<Result<EspAppProgram, string>> => {
  const entry = mapping.entry;
  const region = mapping.ranges.find(
    (range) =>
      range.load_addr <= entry && entry + 2 <= range.load_addr + range.data_len,
  );
  if (entry % 2 !== 0 || region === undefined)
    return err(
      "Select an app with a two-byte-aligned RISC-V entry backed by a complete instruction in one segment.",
    );
  const at = entry - region.load_addr;
  const first = await read(region.dump_offset + at, 2);
  if (
    first.length !== 2 ||
    (first[0]! & 0x1f) === 0x1f ||
    ((first[0]! & 3) === 3 && at + 4 > region.data_len)
  )
    return err(
      "The declared entry lacks a complete 16- or 32-bit RISC-V instruction. Check the selected app and capture the entire segment.",
    );

  const ranges: EspAppProgram["ranges"][number][] = [];
  for (const range of mapping.ranges) {
    const hash = createHash("sha256");
    for (let offset = 0; offset < range.data_len;) {
      const length = Math.min(range.data_len - offset, 64 * 1024);
      const bytes = await read(range.dump_offset + offset, length);
      if (bytes.length !== length)
        return err(
          "The selected app segment ended early. Reinspect the original ESP flash dump.",
        );
      hash.update(bytes);
      offset += length;
    }
    ranges.push({ ...range, sha256: hash.digest("hex") });
  }
  return ok({ ...mapping, ranges });
};

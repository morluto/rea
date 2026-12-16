import { readFile, writeFile } from "node:fs/promises";

import { importVerifierSource } from "./verifier-source-loader.mjs";

const SHT_ARM_ATTRIBUTES = 0x70000003;

/** @type {Promise<typeof import("../../src/domain/elfSectionTable.js")> | undefined} */
let elfSectionTable;

/**
 * Use the domain's complete section-table interpretation, including extended
 * counts. An unreadable table cannot establish that attributes are absent.
 */
const readSectionTable = async (path) => {
  const bytes = await readFile(path);
  elfSectionTable ??= importVerifierSource(
    new URL("../../src/domain/elfSectionTable.ts", import.meta.url).href,
    import.meta.url,
  );
  const { visitElfSectionHeaders } = await elfSectionTable;
  const attributes = [];
  const reader = visitElfSectionHeaders(
    bytes,
    bytes.length,
    (section, index, tables) => {
      if (section.type === SHT_ARM_ATTRIBUTES)
        attributes.push(
          Number(tables.sections.offset) + index * tables.sections.width,
        );
    },
  );
  let next = reader.next();
  while (!next.done) {
    const { offset, size } = next.value;
    next = reader.next(bytes.subarray(offset, offset + size));
  }
  if (!next.value.ok)
    throw new Error(
      `Cannot parse the ELF section table of ${path}: ${next.value.error}`,
    );
  return { bytes, attributes };
};

/** True when the image still carries an SHT_ARM_ATTRIBUTES section. */
export const hasArmAttributes = async (path) => {
  const table = await readSectionTable(path);
  return table.attributes.length > 0;
};

/**
 * Mark every SHT_ARM_ATTRIBUTES section header as SHT_NULL in place, which is
 * what a reader that walks the section table observes as "no declaration".
 * This keeps the variant usable on hosts whose GNU objcopy cannot read ARM.
 */
export const neutralizeArmAttributes = async (path) => {
  const table = await readSectionTable(path);
  if (table.attributes.length === 0)
    throw new Error(`${path} has no SHT_ARM_ATTRIBUTES section to remove`);
  for (const header of table.attributes) {
    // SHT_NULL, with the name index cleared so the section is fully inert.
    table.bytes.fill(0, header, header + 8);
  }
  await writeFile(path, table.bytes);
};

/**
 * Remove .ARM.attributes from the variant copy, preferring a caller-selected
 * or standard objcopy that actually reads ARM input. Selection is proven by the
 * operation itself: a tool that answers --version but cannot parse ARM (GNU
 * objcopy on hosts built without the ARM target) falls through. When no
 * candidate can do it, the built-in ELF neutralizer keeps the lane runnable.
 * A caller-selected tool passes `fallback: false`: its failure is reported
 * instead of being replaced by another tool.
 */
export const removeArmAttributes = async (
  candidates,
  execute,
  path,
  { fallback = true } = {},
) => {
  const failures = [];
  for (const candidate of candidates) {
    try {
      await execute(candidate, ["--remove-section", ".ARM.attributes", path], {
        timeout: 30000,
      });
      if (await hasArmAttributes(path)) {
        failures.push(`${candidate}: section still present`);
        continue;
      }
      return { tool: candidate, failures };
    } catch (error) {
      failures.push(
        `${candidate}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!fallback)
    throw new Error(
      `The selected objcopy could not remove .ARM.attributes: ${failures.join("; ")}`,
    );
  await neutralizeArmAttributes(path);
  return { tool: "builtin-elf-neutralizer", failures };
};

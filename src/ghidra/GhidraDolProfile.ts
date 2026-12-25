import { hexLiteral as hex } from "../domain/hexLiteral.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type { DolHeader } from "../domain/gamecubeDol.js";
import type { JsonValue } from "../domain/jsonValue.js";

export const GHIDRA_GAMECUBE_DOL_LANGUAGE: GhidraLanguageOverride = {
  languageId: "PowerPC:BE:32:default",
  compilerSpecId: "default",
};

const DOL_LANGUAGE_PREFIX = "PowerPC:BE:32:";

export const ghidraDolLanguageUnsupportedReason = (
  override: GhidraLanguageOverride | undefined,
): string | null =>
  override === undefined || override.languageId.startsWith(DOL_LANGUAGE_PREFIX)
    ? null
    : `A GameCube DOL import requires a ${DOL_LANGUAGE_PREFIX}* language; ${override.languageId} is not a big-endian 32-bit PowerPC variant.`;

export const ghidraDolLanguage = (
  override: GhidraLanguageOverride | undefined,
): GhidraLanguageOverride => override ?? GHIDRA_GAMECUBE_DOL_LANGUAGE;

export const ghidraDolSectionFile = (header: DolHeader): string =>
  [
    `plan 2 ${String(header.sections.length)} ${String(header.bssGaps.length)}`,
    ...header.sections.map(
      (section) =>
        `section ${section.kind} ${section.index} ${hex(section.fileOffset)} ${hex(section.address)} ${hex(section.size)}`,
    ),
    ...header.bssGaps.map(
      (gap) => `bss-gap ${hex(gap.address)} ${hex(gap.size)}`,
    ),
    `entry ${hex(header.entryPoint)}`,
  ].join("\n") + "\n";

export const ghidraDolProfileParameters = (
  header: DolHeader,
): Readonly<Record<string, JsonValue>> => ({
  dol_sections: header.sections.map((section) => ({
    kind: section.kind,
    index: section.index,
    file_offset: hex(section.fileOffset),
    address: hex(section.address),
    size: hex(section.size),
  })),
  dol_bss: { address: hex(header.bss.address), size: hex(header.bss.size) },
  dol_bss_overlaps: [...header.bssOverlaps],
});

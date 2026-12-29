import { err, ok, type Result } from "./result.js";
import { readUint32At } from "./binaryContainer.js";
import { truncatedElfRecord } from "./elfRecord.js";

export const ELF_SHN_XINDEX = 0xffff;
const SECTION_INDEX_BYTES = 4;

export type ElfSymbolSection =
  | { readonly kind: "section"; readonly index: number }
  | { readonly kind: "undefined" | "absolute" | "common" }
  | { readonly kind: "reserved"; readonly index: number };

interface SectionIndexLayout {
  readonly type: number;
  readonly link: number;
  readonly size: bigint;
  readonly entry_size: bigint;
  readonly file_backed: boolean;
  readonly compressed: boolean;
}

interface SectionIndexFailure {
  readonly kind: "malformed" | "unsupported";
  readonly message: string;
}

export class ElfSymbolSectionIndexTables<Section extends SectionIndexLayout> {
  readonly #tables = new Map<number, Section | null>();

  constructor(sections: readonly Section[]) {
    for (const section of sections) {
      if (section.type !== 18) continue;
      this.#tables.set(
        section.link,
        this.#tables.has(section.link) ? null : section,
      );
    }
  }

  tableFor(
    symbolTable: number,
    symbolCount: bigint,
  ): Result<Section, SectionIndexFailure> {
    const section = this.#tables.get(symbolTable);
    if (section === undefined || section === null)
      return err({
        kind: "malformed",
        message:
          section === null
            ? "multiple extended symbol section-index tables link to the symbol table"
            : "extended symbol section-index table is unavailable",
      });
    if (section.compressed)
      return err({
        kind: "unsupported",
        message: "extended symbol section-index table is compressed",
      });
    const width = BigInt(SECTION_INDEX_BYTES);
    if (
      !section.file_backed ||
      section.entry_size !== width ||
      section.size !== symbolCount * width
    )
      return err({
        kind: "malformed",
        message: "extended symbol section-index table has an invalid extent",
      });
    return ok(section);
  }
}

const UNDEFINED_SECTION: ElfSymbolSection = Object.freeze({
  kind: "undefined",
});
const ABSOLUTE_SECTION: ElfSymbolSection = Object.freeze({ kind: "absolute" });
const COMMON_SECTION: ElfSymbolSection = Object.freeze({ kind: "common" });

const UNDEFINED_RESULT: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(ok(UNDEFINED_SECTION));
const ABSOLUTE_RESULT: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(ok(ABSOLUTE_SECTION));
const COMMON_RESULT: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(ok(COMMON_SECTION));

const EXTENDED_UNAVAILABLE_ERR: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(
    err<SectionIndexFailure>({
      kind: "malformed",
      message: "extended symbol section-index table is unavailable",
    }),
  );
const EXTENDED_INVALID_ERR: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(
    err<SectionIndexFailure>({
      kind: "malformed",
      message:
        "extended symbol section index does not name an existing section",
    }),
  );
const INVALID_SECTION_ERR: Result<ElfSymbolSection, SectionIndexFailure> =
  Object.freeze(
    err<SectionIndexFailure>({
      kind: "malformed",
      message: "symbol section index does not name an existing section",
    }),
  );

export const readElfSymbolSectionReference = (
  rawIndex: number,
  symbolIndex: number,
  sectionCount: number,
  little: boolean,
  extended?: Uint8Array,
) => {
  if (rawIndex === 0) return UNDEFINED_RESULT;
  if (rawIndex === 0xfff1) return ABSOLUTE_RESULT;
  if (rawIndex === 0xfff2) return COMMON_RESULT;
  if (rawIndex === ELF_SHN_XINDEX) {
    if (extended === undefined) return EXTENDED_UNAVAILABLE_ERR;
    const offset = symbolIndex * SECTION_INDEX_BYTES;
    if (
      !Number.isSafeInteger(symbolIndex) ||
      symbolIndex < 0 ||
      !Number.isSafeInteger(offset)
    )
      return err({
        kind: "malformed" as const,
        message: "invalid symbol position in the extended section-index table",
      });
    const availableBytes = Math.max(0, extended.byteLength - offset);
    if (availableBytes < SECTION_INDEX_BYTES)
      return truncatedElfRecord(
        "extended symbol section-index entry is truncated",
        {
          availableBytes,
          requiredBytes: SECTION_INDEX_BYTES,
        },
      );
    const index = readUint32At(extended, offset, little);
    if (index === 0 || index >= sectionCount) return EXTENDED_INVALID_ERR;
    return ok<ElfSymbolSection>({ kind: "section", index });
  }
  if (rawIndex >= 0xff00)
    return ok<ElfSymbolSection>({ kind: "reserved", index: rawIndex });
  if (rawIndex >= sectionCount) return INVALID_SECTION_ERR;
  return ok<ElfSymbolSection>({ kind: "section", index: rawIndex });
};

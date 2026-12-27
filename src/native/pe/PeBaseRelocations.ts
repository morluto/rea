import type { ByteSource } from "../../domain/byteSource.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import type { PeImage } from "../../domain/native/peImage.js";
import { indexPeSectionRvas } from "../../domain/pe/peSectionRvaIndex.js";
import { readAdmittedRange } from "../../resources/index.js";
import type {
  PeCodeSections,
  PeLoadedSection,
  PeSectionBytes,
} from "./PeSectionBytes.js";

const RELOCATION_DIRECTORY = 5;
const BLOCK_HEADER_BYTES = 8;
const POINTER_TYPE = { 32: 3, 64: 10 } as const;

const fileSpan = ({
  virtual_address: start,
  size,
  offset,
}: PeImage["sections"][number]) => ({
  start,
  end: start + size,
  section: offset,
});

export class PeBaseRelocations {
  readonly #pointers: ReadonlyMap<PeLoadedSection, Uint8Array>;

  constructor(readonly sections: PeSectionBytes) {
    this.#pointers = new Map(
      sections.sections.map((section) => [
        section,
        new Uint8Array(Math.ceil((section.end - section.start) / 8)),
      ]),
    );
  }

  #bit(rva: number) {
    const section = this.sections.sectionAt(rva);
    if (section === undefined) return undefined;
    const offset = rva - section.start;
    return {
      bytes: this.#pointers.get(section)!,
      index: offset >>> 3,
      mask: 1 << (offset & 7),
    };
  }

  #add(rva: number): void {
    const bit = this.#bit(rva);
    if (bit !== undefined) bit.bytes[bit.index]! |= bit.mask;
  }

  has(rva: number): boolean {
    const bit = this.#bit(rva);
    return bit !== undefined && (bit.bytes[bit.index]! & bit.mask) !== 0;
  }

  static async load(
    source: ByteSource,
    { pe: image, sections: loaded }: PeCodeSections,
  ): Promise<PeBaseRelocations | null> {
    const directory = image.pe_data_directories[RELOCATION_DIRECTORY];
    if (directory === undefined || directory.size < BLOCK_HEADER_BYTES)
      return null;
    const { address, size } = directory;
    const sections: ReturnType<typeof fileSpan>[] = [];
    for (const section of image.sections)
      if (section.file_backed && section.size > 0)
        sections.push(fileSpan(section));
    const { section, overlaps, nextStart } =
      indexPeSectionRvas(sections)(address);
    const end = address + size;
    if (
      section === undefined ||
      overlaps ||
      end > section.end ||
      end > nextStart
    )
      return null;
    const reader = new BinaryReader(
      await readAdmittedRange(
        "PE base relocations",
        source,
        section.section + address - section.start,
        size,
      ),
      true,
      "pe",
    );
    const relocations = new PeBaseRelocations(loaded);
    let empty = true;
    let block = 0;
    while (block < size) {
      if (size - block < BLOCK_HEADER_BYTES) return null;
      const page = reader.u32(block);
      const bytes = reader.u32(block + 4);
      if (bytes < BLOCK_HEADER_BYTES || bytes % 2 !== 0 || bytes > size - block)
        return null;
      for (let at = block + BLOCK_HEADER_BYTES; at < block + bytes; at += 2) {
        const entry = reader.u16(at);
        if (entry >>> 12 !== POINTER_TYPE[image.bits]) continue;
        relocations.#add(page + (entry & 0xfff));
        empty = false;
      }
      block += bytes;
    }
    return empty ? null : relocations;
  }
}

import { setImmediate } from "node:timers/promises";

import { BinaryReader } from "../../domain/binaryContainer.js";
import type { PeImage } from "../../domain/native/peImage.js";
import { indexPeSectionRvas } from "../../domain/pe/peSectionRvaIndex.js";
import {
  assertArtifactReadActive,
  readAdmittedRange,
} from "../../resources/index.js";
import type { ByteSource } from "../../domain/byteSource.js";
import { decodeUtf8PreservingBomOrNull } from "../../domain/strictUtf8.js";
import { PE_RVA_END } from "./PeRvaSpans.js";

const IMAGE_SCN_MEM_EXECUTE = 0x20000000;
const IMAGE_SCN_MEM_DISCARDABLE = 0x02000000;
const RESOURCE_DIRECTORY = 2;
const EXCEPTION_DIRECTORY = 3;
const SLOTS_PER_YIELD = 65536;

export interface PeText {
  readonly text: string;
  readonly utf8: boolean;
}

export interface PeLoadedSection {
  readonly start: number;
  readonly end: number;
  readonly fileOffset: number;
  readonly executable: boolean;
  readonly reader: BinaryReader;
}

export interface PeCodeSections {
  readonly pe: PeImage;
  readonly sections: PeSectionBytes;
}

export class PeSectionBytes {
  readonly pointerBytes: 4 | 8;
  readonly overlapping: boolean;
  readonly #baseLow: number;
  readonly #baseHigh: number;
  readonly #sectionAt: ReturnType<typeof indexPeSectionRvas<PeLoadedSection>>;

  constructor(
    readonly sections: readonly PeLoadedSection[],
    image: Pick<PeImage, "bits" | "image_base">,
  ) {
    this.pointerBytes = image.bits === 64 ? 8 : 4;
    this.#baseLow = Number(image.image_base & 0xffffffffn);
    this.#baseHigh = Number(image.image_base >> 32n);
    this.#sectionAt = indexPeSectionRvas(
      sections.map((section) => ({
        start: section.start,
        end: section.end,
        section,
      })),
    );
    this.overlapping = sections.some(
      ({ start }) => this.#sectionAt(start).overlaps,
    );
  }

  static async load(source: ByteSource, image: PeImage) {
    const directories = [RESOURCE_DIRECTORY, EXCEPTION_DIRECTORY].flatMap(
      (index) => image.pe_data_directories[index] ?? [],
    );
    const isDirectory = (section: PeImage["sections"][number]): boolean =>
      directories.some(
        ({ address, size }) =>
          address === section.virtual_address &&
          size >= Math.min(section.size, section.virtual_size),
      );
    const sections: PeLoadedSection[] = [];
    for (const section of image.sections) {
      const executable =
        (section.characteristics & IMAGE_SCN_MEM_EXECUTE) !== 0;
      if (
        section.size === 0 ||
        !section.file_backed ||
        (!executable &&
          ((section.characteristics & IMAGE_SCN_MEM_DISCARDABLE) !== 0 ||
            isDirectory(section)))
      )
        continue;
      sections.push({
        start: section.virtual_address,
        end: section.virtual_address + section.size,
        fileOffset: section.offset,
        executable,
        reader: new BinaryReader(
          await readAdmittedRange(
            "PE section",
            source,
            section.offset,
            section.size,
          ),
          true,
          "pe",
        ),
      });
    }
    return new PeSectionBytes(sections, image);
  }

  async eachPointerSlot(
    signal: AbortSignal | undefined,
    visit: (section: PeLoadedSection, offset: number) => void,
  ): Promise<void> {
    let slots = 0;
    for (const section of this.sections) {
      const last = section.end - section.start - this.pointerBytes;
      for (let offset = 0; offset <= last; offset += this.pointerBytes) {
        if (++slots % SLOTS_PER_YIELD === 0) {
          await setImmediate();
          assertArtifactReadActive(signal);
        }
        visit(section, offset);
      }
    }
  }

  sectionAt(rva: number, bytes = 1): PeLoadedSection | undefined {
    const { section, overlaps, nextStart } = this.#sectionAt(rva);
    const end = rva + bytes;
    return section !== undefined &&
      !overlaps &&
      end <= section.end &&
      end <= nextStart
      ? section.section
      : undefined;
  }

  executable(rva: number): boolean {
    return this.sectionAt(rva)?.executable === true;
  }

  #read(
    rva: number,
    bytes: number,
    read: (reader: BinaryReader, offset: number) => number,
  ): number | null {
    const section = this.sectionAt(rva, bytes);
    return section === undefined
      ? null
      : read(section.reader, rva - section.start);
  }

  u8(rva: number): number | null {
    return this.#read(rva, 1, (reader, offset) => reader.u8(offset));
  }

  u32(rva: number): number | null {
    return this.#read(rva, 4, (reader, offset) => reader.u32(offset));
  }

  i32(rva: number): number | null {
    return this.#read(rva, 4, (reader, offset) => reader.i32(offset));
  }

  pointer(rva: number): number | null {
    const section = this.sectionAt(rva, this.pointerBytes);
    return section === undefined
      ? null
      : this.pointerIn(section, rva - section.start);
  }

  pointerIn({ reader }: PeLoadedSection, offset: number): number | null {
    const low = reader.u32(offset);
    const high = this.pointerBytes === 8 ? reader.u32(offset + 4) : 0;
    const rva = (high - this.#baseHigh) * PE_RVA_END + (low - this.#baseLow);
    return rva > 0 && rva < PE_RVA_END ? rva : null;
  }

  isNull(rva: number): boolean {
    return (
      this.u32(rva) === 0 &&
      (this.pointerBytes === 4 || this.u32(rva + 4) === 0)
    );
  }

  cString(rva: number, maximumBytes: number): PeText | null {
    const section = this.sectionAt(rva);
    if (section === undefined) return null;
    const start = rva - section.start;
    const { bytes } = section.reader;
    const window = bytes.subarray(start, start + maximumBytes + 1);
    const end = window.indexOf(0);
    if (end <= 0 || this.sectionAt(rva, end + 1) === undefined) return null;
    const encoded = window.subarray(0, end);
    const text = decodeUtf8PreservingBomOrNull(encoded);
    return { text: text ?? encoded.toString("latin1"), utf8: text !== null };
  }
}

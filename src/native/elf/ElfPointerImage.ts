import {
  BinaryFormatFailure,
  BinaryReader,
  type BinaryContainer,
} from "../../domain/binaryContainer.js";
import {
  DT_STRTAB,
  DT_SYMTAB,
  readElfDynamicEntry,
} from "../../domain/elfDynamicEntry.js";
import { observeElfStringTableEntry } from "../../domain/elfStringTable.js";
import { elfSymbolSize, readElfSymbolAt } from "../../domain/elfSymbol.js";
import {
  elfAbsoluteRelocationType,
  elfCopyRelocationType,
  readElfRelocationWritesSteps,
  type ElfPointerWrite,
} from "../../domain/native/elfPointerRelocations.js";
import type { ByteSource } from "../../domain/byteSource.js";
import { readElfImageFromReader } from "../../domain/native/elfImage.js";
import { decodeUtf8PreservingBomOrNull } from "../../domain/strictUtf8.js";
import { readAdmittedRange, yieldArtifactRead } from "../../resources/index.js";

const ET_EXEC = 2;
const EM_ARM = 40;
const SHF_ALLOC = 2n;
const SHF_EXECINSTR = 4n;
const WORDS_PER_YIELD = 65536;
const SYMBOL_PREFIX = /^_ZT[ISV]$/u;
const MAXIMUM_SYMBOL_NAME_BYTES = 4096;

type ElfContainer = Extract<BinaryContainer, { format: "elf" }>;

interface Span {
  readonly start: number;
  readonly end: number;
  readonly offset: number;
}

interface ElfSymbolReference {
  readonly name: string | null;
  readonly value: bigint | null;
}

export interface ElfImportedPointer {
  readonly symbol: string | null;
  readonly addend: number;
}

const spansOf = (
  ranges: readonly {
    readonly address: bigint;
    readonly offset: number;
    readonly size: number;
  }[],
): readonly Span[] => {
  const sorted = ranges
    .filter(
      ({ address, size }) =>
        size > 0 && address + BigInt(size) <= BigInt(Number.MAX_SAFE_INTEGER),
    )
    .map(({ address, offset, size }) => ({
      start: Number(address),
      end: Number(address) + size,
      offset,
    }))
    .sort((left, right) => left.start - right.start);
  if (sorted.some(({ start }, index) => start < (sorted[index - 1]?.end ?? 0)))
    throw new BinaryFormatFailure(
      "malformed",
      "ELF load segments or code sections overlap in memory",
    );
  return sorted;
};

const loadSegments = async (
  source: ByteSource,
  declared: ElfContainer,
): Promise<{ readonly bytes: Buffer; readonly container: ElfContainer }> => {
  const chunks: Buffer[] = [];
  let used = 0;
  const load = async (
    address: bigint,
    offset: number,
    size: number,
  ): Promise<number> => {
    const segment = await readAdmittedRange(
      "ELF load segment",
      source,
      offset,
      size,
    );
    const padding = Number(BigInt.asUintN(3, address - BigInt(used)));
    chunks.push(Buffer.alloc(padding), segment);
    const start = used + padding;
    used = start + size;
    return start;
  };
  const mappings: ElfContainer["mappings"][number][] = [];
  for (const { address, offset, size } of declared.mappings)
    mappings.push({ address, size, offset: await load(address, offset, size) });
  const dynamicSegments: ElfContainer["elf"]["dynamicSegments"][number][] = [];
  for (const segment of declared.elf.dynamicSegments)
    dynamicSegments.push({
      ...segment,
      offset: BigInt(
        await load(
          segment.virtual_address,
          Number(segment.offset),
          Number(segment.size),
        ),
      ),
    });
  return {
    bytes: Buffer.concat(chunks),
    container: {
      ...declared,
      mappings,
      elf: { ...declared.elf, dynamicSegments },
    },
  };
};

const spansWithout = (
  spans: readonly Span[],
  excluded: readonly Span[],
): readonly Span[] =>
  spans.flatMap(({ start, end, offset }) => {
    const kept: Span[] = [];
    let from = start;
    for (const hole of excluded) {
      if (hole.end <= from || hole.start >= end) continue;
      if (hole.start > from)
        kept.push({
          start: from,
          end: hole.start,
          offset: offset + from - start,
        });
      from = hole.end;
    }
    if (from < end)
      kept.push({ start: from, end, offset: offset + from - start });
    return kept;
  });

const spanAt = (
  spans: readonly Span[],
  address: number,
  bytes: number,
): Span | undefined => {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle]!.end <= address) low = middle + 1;
    else high = middle;
  }
  const span = spans[low];
  return span !== undefined &&
    span.start <= address &&
    address + bytes <= span.end
    ? span
    : undefined;
};

export class ElfPointerImage {
  readonly wordBytes: 4 | 8;
  readonly fixed: boolean;
  readonly #spans: readonly Span[];
  readonly #copies = new Map<number, string>();
  readonly #code: readonly Span[];
  readonly #data: readonly Span[];
  readonly #little: boolean;
  readonly #reader: BinaryReader;
  readonly #thumb: boolean;
  readonly #relocated: Uint8Array;
  readonly #imports = new Map<number, ElfImportedPointer>();
  #issues: readonly string[] = [];

  private constructor(
    readonly bytes: Buffer,
    readonly container: ElfContainer,
  ) {
    this.wordBytes = container.bits === 64 ? 8 : 4;
    this.fixed = container.elf.type === ET_EXEC;
    this.#little = container.byte_order === "little";
    this.#reader = new BinaryReader(bytes, this.#little, "elf");
    this.#thumb = container.elf.machine === EM_ARM;
    this.#spans = spansOf(container.mappings);
    const codeSections = container.sections.flatMap((section) =>
      section.format === "elf" &&
      section.file_backed &&
      (section.flags & SHF_EXECINSTR) !== 0n &&
      (section.flags & SHF_ALLOC) !== 0n
        ? [section]
        : [],
    );
    const knownCode = spansOf(codeSections);
    this.#code =
      knownCode.length > 0
        ? knownCode
        : spansOf(container.executable_mappings ?? []);
    this.#data = spansWithout(this.#spans, knownCode);
    this.#relocated = new Uint8Array(Math.ceil(bytes.length / 32));
  }

  get issues(): readonly string[] {
    return this.#issues;
  }

  static async load(
    source: ByteSource,
    operation: string,
    admit: () => void,
    signal: AbortSignal | undefined,
  ): Promise<ElfPointerImage> {
    const declared = await readElfImageFromReader(source, operation, () =>
      yieldArtifactRead(signal),
    );
    if (declared.mappings.length === 0)
      throw new BinaryFormatFailure(
        "unsupported",
        "This ELF file has no segments to load, like an object file or a kernel module; inspect the linked program or library instead",
      );
    const { bytes, container } = await loadSegments(source, declared);
    const image = new ElfPointerImage(bytes, container);
    const { bits, elf } = container;
    const symbolAt = image.#symbolReader();
    const steps = readElfRelocationWritesSteps(
      bytes,
      {
        bits,
        little: image.#little,
        machine: elf.machine,
        dynamicSegments: elf.dynamicSegments,
        mappings: container.mappings,
        zeroFills: container.zero_fills,
      },
      { unsupported: "record", wholeExtents: true },
    );
    let step = steps.next();
    while (!step.done) {
      if (step.value === undefined) {
        await yieldArtifactRead(signal);
      } else image.#apply(step.value, symbolAt, admit);
      step = steps.next();
    }
    image.#issues = step.value.issues;
    return image;
  }

  #apply(
    { address, width, value, file_offset: offset, ...record }: ElfPointerWrite,
    symbolAt: (index: number) => ElfSymbolReference | null,
    admit: () => void,
  ): void {
    const { bits, elf } = this.container;
    const { kind } = record.source;
    const target = Number(address);
    if (kind === elfCopyRelocationType(elf.machine, bits)) {
      const name = symbolAt(record.symbol_index ?? 0)?.name;
      if (name === undefined || name === null) return;
      admit();
      this.#copies.set(target, name);
      return;
    }
    if (width !== this.wordBytes || offset === null) return;
    if (value !== null) {
      this.#store(offset, value);
      return;
    }
    if (kind !== elfAbsoluteRelocationType(elf.machine, bits)) return;
    const symbol = record.symbol_index ? symbolAt(record.symbol_index) : null;
    if (symbol === null) return;
    const addend =
      record.addend === null
        ? this.#signedWord(offset)
        : Number(BigInt.asIntN(bits, record.addend));
    if (symbol.value !== null) {
      this.#store(offset, symbol.value + BigInt(addend));
      return;
    }
    admit();
    this.#imports.set(target, { symbol: symbol.name, addend });
  }

  #store(offset: number, value: bigint): void {
    const word = BigInt.asUintN(this.container.bits, value);
    if (this.wordBytes === 4) {
      if (this.#little) this.bytes.writeUInt32LE(Number(word), offset);
      else this.bytes.writeUInt32BE(Number(word), offset);
    } else if (this.#little) this.bytes.writeBigUInt64LE(word, offset);
    else this.bytes.writeBigUInt64BE(word, offset);
    this.#relocated[offset >>> 5]! |= 1 << ((offset >>> 2) & 7);
  }

  #signedWord(offset: number): number {
    return this.wordBytes === 4
      ? this.#reader.i32(offset)
      : Number(this.#reader.i64(offset));
  }

  #symbolReader(): (index: number) => ElfSymbolReference | null {
    const { bytes, container } = this;
    const { bits } = container;
    const tables = new Map<bigint, number>();
    for (const { offset, size } of container.elf.dynamicSegments) {
      const end = Number(offset + size);
      for (let at = Number(offset); at < end; at += 2 * this.wordBytes) {
        const entry = readElfDynamicEntry(
          bytes.subarray(at, end),
          bits,
          this.#little,
        );
        if (!entry.ok || entry.value.tag === 0n) break;
        const { tag, value } = entry.value;
        if (tag !== DT_SYMTAB && tag !== DT_STRTAB) continue;
        const table = this.offsetOf(Number(value), 1);
        if (table !== null) tables.set(tag, table);
      }
    }
    const symbols = tables.get(DT_SYMTAB);
    const strings = tables.get(DT_STRTAB);
    if (symbols === undefined || strings === undefined) return () => null;
    return (index) => {
      const symbol = readElfSymbolAt(
        bytes,
        symbols + index * elfSymbolSize(bits),
        bits,
        this.#little,
      );
      if (symbol === null) return null;
      const name = observeElfStringTableEntry(
        bytes,
        strings + symbol.name_offset,
        MAXIMUM_SYMBOL_NAME_BYTES,
      ).bytes?.toString("latin1");
      return {
        name: name === undefined || name === "" ? null : name,
        value: symbol.section_index === 0 ? null : symbol.value,
      };
    };
  }

  offsetOf(address: number, bytes: number): number | null {
    const span = spanAt(this.#spans, address, bytes);
    return span === undefined ? null : span.offset + address - span.start;
  }

  importedAt(address: number): ElfImportedPointer | undefined {
    return this.#imports.get(address);
  }

  pointerAt(address: number): number | null {
    const offset = this.offsetOf(address, this.wordBytes);
    if (offset === null || this.#imports.has(address)) return null;
    if (
      !this.fixed &&
      (this.#relocated[offset >>> 5]! & (1 << ((offset >>> 2) & 7))) === 0
    )
      return null;
    const value = this.#signedWord(offset);
    const unsigned =
      this.wordBytes === 4 ? value >>> 0 : value < 0 ? null : value;
    return unsigned === 0 ? null : unsigned;
  }

  integerAt(address: number): number | null {
    const offset = this.offsetOf(address, this.wordBytes);
    return offset === null || this.#imports.has(address)
      ? null
      : this.#signedWord(offset);
  }

  u32(address: number): number | null {
    const offset = this.offsetOf(address, 4);
    return offset === null ? null : this.#reader.u32(offset);
  }

  codeAt(address: number): number | null {
    const value = this.pointerAt(address);
    if (value === null) return null;
    const code = this.codeAddress(value);
    return spanAt(this.#code, code, 1) === undefined ? null : code;
  }

  text(address: number, maximumBytes: number) {
    const span = spanAt(this.#spans, address, 1);
    if (span === undefined) return null;
    const start = span.offset + address - span.start;
    const window = this.bytes.subarray(
      start,
      Math.min(start + maximumBytes + 1, span.offset + span.end - span.start),
    );
    const end = window.indexOf(0);
    if (end <= 0) return null;
    const encoded = window.subarray(0, end);
    const text = decodeUtf8PreservingBomOrNull(encoded);
    return { text: text ?? encoded.toString("latin1"), utf8: text !== null };
  }

  addressesOfTypeName(text: string): readonly number[] {
    const wanted = Buffer.concat([
      Buffer.from(text, "latin1"),
      Buffer.alloc(1),
    ]);
    return this.#spans.flatMap(({ start, end, offset }) => {
      const window = this.bytes.subarray(offset, offset + end - start);
      const found: number[] = [];
      for (
        let at = window.indexOf(wanted);
        at !== -1;
        at = window.indexOf(wanted, at + 1)
      )
        if (!SYMBOL_PREFIX.test(window.toString("latin1", at - 4, at)))
          found.push(start + at);
      return found;
    });
  }

  symbolCopiedTo(address: number): string | undefined {
    return this.#copies.get(address);
  }

  codeAddress(address: number): number {
    return this.#thumb ? address - (address % 2) : address;
  }

  #nextRelocated(offset: number): number {
    const groups = this.#relocated;
    let group = (offset >>> 5) + 1;
    while (group < groups.length && groups[group] === 0) group += 1;
    return Math.max(offset + this.wordBytes, group * 32);
  }

  async eachPointer(
    signal: AbortSignal | undefined,
    visit: (address: number) => void,
  ): Promise<void> {
    const { wordBytes } = this;
    let words = 0;
    for (const { start, end, offset } of this.#data) {
      const toOffset = offset - start;
      let at = Math.ceil(start / wordBytes) * wordBytes;
      while (at + wordBytes <= end) {
        if (++words % WORDS_PER_YIELD === 0) await yieldArtifactRead(signal);
        if (!this.fixed && this.#relocated[(at + toOffset) >>> 5] === 0) {
          at = this.#nextRelocated(at + toOffset) - toOffset;
          continue;
        }
        if (this.pointerAt(at) !== null) visit(at);
        at += wordBytes;
      }
    }
    for (const address of this.#imports.keys()) visit(address);
  }
}

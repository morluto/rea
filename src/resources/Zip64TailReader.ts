import { Reader } from "@zip.js/zip.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "../domain/zip/zipCentralHeader.js";
import {
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
  ZIP64_END,
  ZIP64_LOCATOR,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndHasClassicDirectoryFields,
  zipEndOfCentralDirectoryCandidates,
  type ZipEndOfCentralDirectory,
} from "../domain/zipEndOfCentralDirectory.js";

export class Zip64TailReader extends Reader<Reader<unknown>> {
  #initPromise: Promise<void> | undefined;
  #sentinel: number | undefined;

  constructor(private readonly source: Reader<unknown>) {
    super(source);
  }

  override init(): Promise<void> {
    this.#initPromise ??= this.#initialize();
    return this.#initPromise;
  }

  async #binary(at: number, length: number): Promise<BinaryReader> {
    return new BinaryReader(
      Buffer.from(await this.source.readUint8Array(at, length)),
      true,
      "zip",
    );
  }

  async #initialize(): Promise<void> {
    await this.source.init?.();
    this.size = this.source.size;
    const fullTailAt = Math.max(
      0,
      this.size - ZIP_EOCD_BYTES - ZIP_MAX_COMMENT_BYTES,
    );
    const tailAt = Math.max(
      0,
      this.size - ZIP_EOCD_BYTES - ZIP64_LOCATOR.bytes,
    );
    if (await this.#resolveTail(tailAt, this.size)) return;
    if (fullTailAt < tailAt) await this.#resolveTail(fullTailAt, tailAt);
  }

  async #resolveTail(tailAt: number, before: number): Promise<boolean> {
    const tail = await this.source.readUint8Array(tailAt, this.size - tailAt);
    for (const classic of zipEndOfCentralDirectoryCandidates(tail)) {
      const endAt = tailAt + classic.offset;
      if (
        endAt >= before ||
        !zipEndHasClassicDirectoryFields(classic) ||
        classic.totalEntries === 0 ||
        classic.directorySize < classic.totalEntries * ZIP_CENTRAL_HEADER.bytes
      )
        continue;
      const directoryEnd = classic.directoryOffset + classic.directorySize;
      const optional = directoryEnd !== endAt;
      if (
        optional &&
        !(await this.#matchesZip64(tail, tailAt, classic, directoryEnd))
      )
        continue;
      const header = await this.#binary(
        classic.directoryOffset,
        ZIP_CENTRAL_HEADER.bytes,
      );
      if (!readZipCentralExtent(header, 0, classic.directorySize).ok) continue;
      if (optional) this.#sentinel = endAt + 16;
      return true;
    }
    return false;
  }

  async #matchesZip64(
    tail: Uint8Array,
    tailAt: number,
    classic: ZipEndOfCentralDirectory,
    recordAt: number,
  ): Promise<boolean> {
    const locatorOffset = classic.offset - ZIP64_LOCATOR.bytes;
    const locatorAt = tailAt + locatorOffset;
    if (recordAt + ZIP64_END.fixedBytes > locatorAt) return false;
    const locatorReader =
      locatorOffset < 0
        ? await this.#binary(locatorAt, ZIP64_LOCATOR.bytes)
        : BinaryReader.fromView(tail, true, "zip");
    const locator = readZip64Locator(locatorReader, Math.max(0, locatorOffset));
    if (
      locator === undefined ||
      !zip64LocatorUsesSingleVolume(locator) ||
      locator.recordOffset !== BigInt(recordAt)
    )
      return false;
    const record = readZip64DirectoryRecord(
      await this.#binary(recordAt, ZIP64_END.fixedBytes),
      0,
      locatorAt - recordAt,
    );
    if (!record.ok) return false;
    const wide = record.value;
    return (
      wide.end === locatorAt - recordAt &&
      zip64EndUsesSingleVolume(wide) &&
      wide.entriesOnDisk === BigInt(classic.entriesOnDisk) &&
      wide.totalEntries === BigInt(classic.totalEntries) &&
      wide.directorySize === BigInt(classic.directorySize) &&
      wide.directoryOffset === BigInt(classic.directoryOffset)
    );
  }

  override async readUint8Array(
    index: number,
    length: number,
  ): Promise<Uint8Array> {
    await this.init();
    const bytes = await this.source.readUint8Array(index, length);
    const sentinel = this.#sentinel;
    if (
      sentinel === undefined ||
      index >= sentinel + 4 ||
      index + bytes.length <= sentinel
    )
      return bytes;
    const view = Uint8Array.from(bytes);
    view.fill(
      0xff,
      Math.max(0, sentinel - index),
      Math.min(view.length, sentinel + 4 - index),
    );
    return view;
  }
}

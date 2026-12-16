import { Reader } from "@zip.js/zip.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "../domain/zip/zipCentralHeader.js";
import {
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP64_END,
  ZIP64_LOCATOR,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndOfCentralDirectoryCandidates,
  zipEndUsesSingleVolume,
} from "../domain/zipEndOfCentralDirectory.js";

/** Let zip.js consume an optional, consistent ZIP64 tail without moving bytes. */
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
    const tailAt = Math.max(
      0,
      this.size - ZIP_EOCD_BYTES - ZIP_MAX_COMMENT_BYTES,
    );
    const tail = await this.source.readUint8Array(tailAt, this.size - tailAt);
    const classic = zipEndOfCentralDirectoryCandidates(tail).next().value;
    const limits = ZIP_CLASSIC_DIRECTORY_LIMITS;
    if (
      classic === undefined ||
      !zipEndUsesSingleVolume(classic) ||
      classic.totalEntries === limits.count
    )
      return;
    const endAt = tailAt + classic.offset;
    const locatorAt = endAt - ZIP64_LOCATOR.bytes;
    if (locatorAt < 0) return;
    const locator = readZip64Locator(
      await this.#binary(locatorAt, ZIP64_LOCATOR.bytes),
      0,
    );
    if (
      locator === undefined ||
      !zip64LocatorUsesSingleVolume(locator) ||
      locator.recordOffset > BigInt(locatorAt - ZIP64_END.fixedBytes)
    )
      return;
    const recordAt = Number(locator.recordOffset);
    const record = readZip64DirectoryRecord(
      await this.#binary(recordAt, ZIP64_END.fixedBytes),
      0,
      locatorAt - recordAt,
    );
    if (!record.ok) return;
    const wide = record.value;
    if (
      wide.end !== locatorAt - recordAt ||
      !zip64EndUsesSingleVolume(wide) ||
      wide.entriesOnDisk !== BigInt(classic.entriesOnDisk) ||
      wide.totalEntries !== BigInt(classic.totalEntries) ||
      wide.entriesOnDisk !== wide.totalEntries ||
      wide.directorySize !== BigInt(classic.directorySize) ||
      wide.directoryOffset !== BigInt(classic.directoryOffset) ||
      wide.directoryOffset + wide.directorySize !== BigInt(recordAt)
    )
      return;
    if (
      !readZipCentralExtent(
        await this.#binary(classic.directoryOffset, ZIP_CENTRAL_HEADER.bytes),
        0,
        classic.directorySize,
      ).ok
    )
      return;
    // Only the library's read view receives the equivalent ZIP64 sentinel.
    // The source, directory records, member offsets and member bytes stay intact.
    this.#sentinel = endAt + 16;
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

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
    const narrow = await this.#resolveTail(tailAt);
    if (narrow.sentinel !== undefined) {
      this.#sentinel = narrow.sentinel;
      return;
    }
    if (narrow.resolved || fullTailAt >= tailAt) return;
    const wide = await this.#resolveTail(fullTailAt);
    if (wide.sentinel !== undefined) this.#sentinel = wide.sentinel;
  }

  async #resolveTail(tailAt: number): Promise<{
    readonly sentinel: number | undefined;
    readonly resolved: boolean;
  }> {
    const tail = await this.source.readUint8Array(tailAt, this.size - tailAt);
    const limits = ZIP_CLASSIC_DIRECTORY_LIMITS;
    for (const classic of zipEndOfCentralDirectoryCandidates(tail)) {
      if (
        !zipEndUsesSingleVolume(classic) ||
        classic.totalEntries === limits.count
      )
        return { sentinel: undefined, resolved: true };
      const sentinel = await this.#sentinelFor(tail, tailAt, classic);
      if (sentinel !== undefined) return { sentinel, resolved: true };
      if (
        classic.entriesOnDisk === classic.totalEntries &&
        classic.directorySize !== limits.size &&
        classic.directoryOffset !== limits.offset
      )
        return { sentinel: undefined, resolved: true };
    }
    return { sentinel: undefined, resolved: false };
  }

  async #sentinelFor(
    tail: Uint8Array,
    tailAt: number,
    classic: ZipEndOfCentralDirectory,
  ): Promise<number | undefined> {
    const endAt = tailAt + classic.offset;
    const locatorAt = endAt - ZIP64_LOCATOR.bytes;
    if (locatorAt < 0) return undefined;
    const locatorOffset = locatorAt - tailAt;
    const locatorReader =
      locatorOffset < 0
        ? await this.#binary(locatorAt, ZIP64_LOCATOR.bytes)
        : new BinaryReader(
            Buffer.from(tail.buffer, tail.byteOffset, tail.byteLength),
            true,
            "zip",
          );
    const locator = readZip64Locator(locatorReader, Math.max(0, locatorOffset));
    if (
      locator === undefined ||
      !zip64LocatorUsesSingleVolume(locator) ||
      locator.recordOffset > BigInt(locatorAt - ZIP64_END.fixedBytes)
    )
      return undefined;
    const recordAt = Number(locator.recordOffset);
    const record = readZip64DirectoryRecord(
      await this.#binary(recordAt, ZIP64_END.fixedBytes),
      0,
      locatorAt - recordAt,
    );
    if (!record.ok) return undefined;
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
      return undefined;
    if (
      !readZipCentralExtent(
        await this.#binary(classic.directoryOffset, ZIP_CENTRAL_HEADER.bytes),
        0,
        classic.directorySize,
      ).ok
    )
      return undefined;
    return endAt + 16;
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

import {
  Uint8ArrayWriter,
  WARNING_MISMATCHED_LOCAL_FILE_HEADER_CRC32_OR_SIZES,
  type Entry,
  type EntryGetDataOptions,
  type FileEntry,
  type Writer,
} from "@zip.js/zip.js";

import { Budget } from "../domain/budget.js";

export const zipMemberSize = (value: number | undefined): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export const isZipFileEntry = (entry: Entry): entry is FileEntry =>
  !entry.directory && "getData" in entry;

export type ZipMemberBudgetExceeded = (required?: number) => Error;

const LOCAL_CHECK_FIELDS = [
  "crc32",
  "compressedSize",
  "uncompressedSize",
] as const;

const onlyOmitsLocalChecks = (entry: FileEntry, cause: unknown): boolean =>
  cause instanceof Error &&
  "reason" in cause &&
  cause.reason === WARNING_MISMATCHED_LOCAL_FILE_HEADER_CRC32_OR_SIZES &&
  entry.localDirectory?.bitFlag.dataDescriptor === false &&
  LOCAL_CHECK_FIELDS.every((field) => {
    const local = entry.localDirectory?.[field];
    return local === 0 || local === entry[field];
  });

export const readZipMemberData = async <T>(
  entry: FileEntry,
  writer: Writer<T> | WritableStream,
  options: EntryGetDataOptions,
): Promise<T> => {
  try {
    return await entry.getData(writer, options);
  } catch (cause: unknown) {
    if (!onlyOmitsLocalChecks(entry, cause)) throw cause;
    return entry.getData(writer, { ...options, checkLocalDirectory: false });
  }
};

class BoundedUint8ArrayWriter extends Uint8ArrayWriter {
  readonly #budget: Budget;

  constructor(
    maximum: number,
    private readonly exceeded: ZipMemberBudgetExceeded,
  ) {
    super();
    this.#budget = new Budget(maximum);
  }

  override async init(size?: number): Promise<void> {
    if (size !== undefined && size > this.#budget.maximum)
      throw this.exceeded(size);
    await super.init?.(size);
  }

  override async writeUint8Array(array: Uint8Array): Promise<void> {
    this.#budget.charge(array.length, () => this.exceeded());
    await super.writeUint8Array(array);
  }
}

export const readBoundedZipMember = (
  entry: FileEntry,
  signal: AbortSignal | undefined,
  maximum: number,
  exceeded: ZipMemberBudgetExceeded,
): Promise<Uint8Array> => {
  const declared = zipMemberSize(entry.uncompressedSize);
  if (declared !== null && declared > maximum) throw exceeded(declared);
  return readZipMemberData(
    entry,
    new BoundedUint8ArrayWriter(maximum, exceeded),
    { checkSignature: true, ...(signal === undefined ? {} : { signal }) },
  );
};

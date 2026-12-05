import { Uint8ArrayWriter, type Entry, type FileEntry } from "@zip.js/zip.js";

import { Budget } from "../domain/budget.js";

export const zipMemberSize = (value: number | undefined): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export const isZipFileEntry = (entry: Entry): entry is FileEntry =>
  !entry.directory && "getData" in entry;

/**
 * Refuses a member whose declared size exceeds the budget with that size as
 * its requirement. A member without a usable declared size is stopped at the
 * first chunk past the budget; its total is unknown, so no requirement is
 * passed.
 */
export type ZipMemberBudgetExceeded = (required?: number) => Error;

/** Refuse expansion past the metadata budget before buffering more output. */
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

/** Bound the declared and emitted bytes of one buffered member. */
export const readBoundedZipMember = (
  entry: FileEntry,
  signal: AbortSignal | undefined,
  maximum: number,
  exceeded: ZipMemberBudgetExceeded,
): Promise<Uint8Array> => {
  const declared = zipMemberSize(entry.uncompressedSize);
  if (declared !== null && declared > maximum) throw exceeded(declared);
  return entry.getData(new BoundedUint8ArrayWriter(maximum, exceeded), {
    checkSignature: true,
    ...(signal === undefined ? {} : { signal }),
  });
};

import type { FileHandle } from "node:fs/promises";
import type { ElfDeclarationRead } from "../domain/elfDeclaredRanges.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";

/** Drive bounded ELF reads from one descriptor; the consumer owns cancellation. */
export const readElfDeclarations = async <T>(
  handle: FileHandle,
  prefix: Buffer,
  steps: Generator<ElfDeclarationRead, T, Buffer>,
  checkCancelled: () => void,
): Promise<T> => {
  let next = steps.next();
  let window: Buffer | undefined;
  while (!next.done) {
    checkCancelled();
    const { offset, size } = next.value;
    let bytes: Buffer;
    if (offset + size <= prefix.length)
      bytes = prefix.subarray(offset, offset + size);
    else {
      window ??= Buffer.allocUnsafe(64 * 1024);
      bytes = await readFileHandleRange(
        handle,
        offset,
        size,
        checkCancelled,
        window.subarray(0, size),
      );
    }
    checkCancelled();
    next = steps.next(bytes);
  }
  return next.value;
};

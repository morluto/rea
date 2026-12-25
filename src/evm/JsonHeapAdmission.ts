import { getHeapStatistics, type HeapInfo } from "node:v8";

const BYTES_PER_CHECKPOINT = 1024 * 1024;
const TEXT_COPIES = 2;
const STRUCTURE_BYTES = 48;
const FIRST_TWO_BYTE_STRING_LEAD = 0xc4;

const YOUNG_GENERATION_MAXIMUM_BYTES = 192 * 1024 * 1024;
const YOUNG_GENERATION_MAXIMUM_SHARE = 0.6;

export const retainableHeapBytes = (
  heap: Pick<
    HeapInfo,
    "total_available_size" | "heap_size_limit"
  > = getHeapStatistics(),
): number =>
  Math.max(
    0,
    heap.total_available_size -
      Math.min(
        YOUNG_GENERATION_MAXIMUM_BYTES,
        heap.heap_size_limit * YOUNG_GENERATION_MAXIMUM_SHARE,
      ),
  );

export const estimateJsonHeapBytes = async (
  json: Uint8Array,
  checkpoint: () => Promise<void>,
): Promise<number> => {
  let structure = 0;
  let quoted = false;
  let codeUnitBytes = 1;
  for (let start = 0; start < json.length;) {
    const end = Math.min(start + BYTES_PER_CHECKPOINT, json.length);
    let index = start;
    for (; index < end; index += 1) {
      const byte = json[index]!;
      if (byte >= FIRST_TWO_BYTE_STRING_LEAD) codeUnitBytes = 2;
      if (byte === 0x22) quoted = !quoted;
      else if (quoted) {
        if (byte === 0x5c) index += 1;
      } else if (
        byte === 0x7b ||
        byte === 0x5b ||
        byte === 0x3a ||
        byte === 0x2c
      )
        structure += 1;
    }
    start = index;
    await checkpoint();
  }
  return (
    json.length * codeUnitBytes * TEXT_COPIES + structure * STRUCTURE_BYTES
  );
};

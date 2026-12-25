import type { RawBinaryLoad } from "./binaryTargetTypes.js";
import { admitRawBinary, parseRawBinaryEntryPoint } from "./rawBinary.js";

export const rawLoadAtEntry = (entryPoint: string): RawBinaryLoad => {
  const parsed = parseRawBinaryEntryPoint(entryPoint);
  if (!parsed.ok) throw new Error(parsed.error);
  return {
    baseAddress: parsed.value.canonical,
    entryPoint: parsed.value.canonical,
    entrySource: { kind: "caller" },
  };
};

export const vectorTableWords = (
  initialStackPointer: number,
  reset: number,
): Uint8Array => {
  const words = new Uint8Array(8);
  const view = new DataView(words.buffer);
  view.setUint32(0, initialStackPointer, true);
  view.setUint32(4, reset, true);
  return words;
};

export const superhVectorTableWords = (
  resetPc: number,
  initialStackPointer: number,
): Uint8Array => {
  const words = new Uint8Array(8);
  const view = new DataView(words.buffer);
  view.setUint32(0, resetPc, false);
  view.setUint32(4, initialStackPointer, false);
  return words;
};

export const admittedRawLoad = (
  selection: Parameters<typeof admitRawBinary>[0],
  words?: Uint8Array,
): RawBinaryLoad => {
  const admitted = admitRawBinary(selection);
  if (!admitted.ok) throw new Error(admitted.error.reason);
  if (!("admit" in admitted.value)) return admitted.value.load;
  if (words === undefined)
    throw new Error("the selection reads Reset from the vector table");
  const finished = admitted.value.admit(words);
  if (!finished.ok) throw new Error(finished.error.reason);
  return finished.value.load;
};

import type { MachoSegmentDeclaration } from "../../domain/binaryContainer.js";
import { lookupInterval, type IntervalIndex } from "./MachoAddressIndex.js";

const VM_PROT_EXECUTE = 4;
export const MH_OBJECT = 1;

export const machHeaderAddress = (
  fileType: number,
  mappings: IntervalIndex<bigint | null>,
): bigint | null => {
  if (fileType === MH_OBJECT) return 0n;
  const delta = lookupInterval(mappings, 0n);
  return delta === undefined || delta === null ? null : delta;
};

export const executableSegment = (segment: MachoSegmentDeclaration): boolean =>
  (segment.protection & VM_PROT_EXECUTE) !== 0 && segment.name !== "__PAGEZERO";

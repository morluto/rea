import {
  PoolByteBitset,
  type CompactCandidateBuffer,
} from "./firmwareLiteralPoolDecoders.js";

const OVERLAP_COOPERATIVE_STEP = 16_384;

/**
 * Shared literal-pool slot overlap filter used by both `inspect_firmware_mmio`
 * and `inspect_firmware_hardware_footprint`. Marks all candidate target words,
 * confirms pool slots referenced by instructions that do not themselves overlap
 * any target word, and counts surviving non-overlapping candidates.
 */
export function* filterPoolSlotOverlapsSteps(
  candidates: CompactCandidateBuffer,
  fileByteLength: number,
): Generator<
  "step",
  {
    readonly confirmedPoolBytes: PoolByteBitset;
    readonly retainedCount: number;
    readonly suppressedCount: number;
  },
  void
> {
  const allTargets = new PoolByteBitset(fileByteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % OVERLAP_COOPERATIVE_STEP === 0) yield "step";
    allTargets.markWord(candidates.poolOffsetAt(i));
  }
  const confirmedPoolBytes = new PoolByteBitset(fileByteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % OVERLAP_COOPERATIVE_STEP === 0) yield "step";
    const insnOff = candidates.insnOffsetAt(i);
    const insnSize = candidates.insnSizeAt(i);
    if (!allTargets.overlaps(insnOff, insnSize)) {
      confirmedPoolBytes.markWord(candidates.poolOffsetAt(i));
    }
  }
  // not-an-allowance: count of candidate pool loads whose instruction spans do not overlap confirmed pool words
  let retainedCount = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && i % OVERLAP_COOPERATIVE_STEP === 0) yield "step";
    if (
      !confirmedPoolBytes.overlaps(
        candidates.insnOffsetAt(i),
        candidates.insnSizeAt(i),
      )
    ) {
      retainedCount += 1;
    }
  }
  return {
    confirmedPoolBytes,
    retainedCount,
    suppressedCount: candidates.length - retainedCount,
  };
}

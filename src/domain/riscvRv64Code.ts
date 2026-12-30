import {
  elfHeaderTableBatches,
  type ElfDeclarationRead,
  type ElfTableDeclarations,
} from "./elfDeclaredRanges.js";
import { readElfProgramHeader } from "./elfProgramHeader.js";
import { hexLiteral } from "./hexLiteral.js";
import type { RiscvRv64CodeCandidate } from "./binaryTargetTypes.js";

const PT_LOAD = 1;
const PF_X = 1;
const READ_WINDOW_BYTES = 64 * 1024;
const MAX_CANDIDATES = 8;
const CANDIDATE_SCAN_MAX_BYTES = 1024 * 1024;

const candidateAt = (
  bytes: Buffer,
  at: number,
): RiscvRv64CodeCandidate["mnemonic"] | undefined => {
  const half = bytes.readUInt16LE(at);
  const quadrant = half & 0x3;
  const operation = (half >>> 13) & 0x7;
  if (quadrant === 0)
    return operation === 3 ? "c.ld" : operation === 7 ? "c.sd" : undefined;
  if (quadrant === 2) {
    if (operation === 3 && ((half >>> 7) & 0x1f) !== 0) return "c.ldsp";
    if (operation === 7) return "c.sdsp";
  }
  return undefined;
};

function* inspectSegment(
  offset: bigint,
  virtualAddress: bigint,
  size: bigint,
): Generator<ElfDeclarationRead, readonly RiscvRv64CodeCandidate[], Buffer> {
  const candidates: RiscvRv64CodeCandidate[] = [];
  for (
    let read = 0n;
    read < size && candidates.length < MAX_CANDIDATES;
    read += BigInt(READ_WINDOW_BYTES)
  ) {
    const requested = Number(
      size - read < BigInt(READ_WINDOW_BYTES)
        ? size - read
        : BigInt(READ_WINDOW_BYTES),
    );
    const bytes = yield {
      offset: Number(offset + read),
      size: requested,
    };
    const available = Math.min(bytes.length, requested);
    const whole = available - (available % 2);
    for (
      let at = 0;
      at < whole && candidates.length < MAX_CANDIDATES;
      at += 2
    ) {
      const mnemonic = candidateAt(bytes, at);
      if (mnemonic !== undefined)
        candidates.push({
          address: hexLiteral(virtualAddress + read + BigInt(at)),
          fileOffset: hexLiteral(offset + read + BigInt(at)),
          bytes: bytes.toString("hex", at, at + 2),
          mnemonic,
        });
    }
    if (bytes.length !== requested) return candidates;
  }
  return candidates;
}

export function* readRiscvRv64CodeCandidates(
  tables: ElfTableDeclarations,
): Generator<
  ElfDeclarationRead,
  readonly RiscvRv64CodeCandidate[] | undefined,
  Buffer
> {
  if (tables.header.elfClass !== 32 || tables.header.byteOrder !== "little")
    return undefined;
  const little = tables.header.byteOrder === "little";
  const segments: {
    readonly offset: bigint;
    readonly virtualAddress: bigint;
    readonly fileSize: bigint;
  }[] = [];
  let remaining = BigInt(CANDIDATE_SCAN_MAX_BYTES);
  const candidates: RiscvRv64CodeCandidate[] = [];
  for (const { index, count, offset, size } of elfHeaderTableBatches(
    tables.programs,
  )) {
    const bytes = yield { offset, size };
    if (bytes.length !== size) return undefined;
    for (let item = 0; item < count; item += 1) {
      const parsed = readElfProgramHeader(
        bytes.subarray(
          item * tables.programs.width,
          (item + 1) * tables.programs.width,
        ),
        tables.header.elfClass,
        little,
      );
      if (!parsed.ok) return undefined;
      const segment = parsed.value;
      if (
        segment.type !== PT_LOAD ||
        (segment.flags & PF_X) === 0 ||
        segment.fileSize < 2n
      )
        continue;
      const fileSize =
        remaining < segment.fileSize ? remaining : segment.fileSize;
      remaining -= fileSize;
      if (fileSize < 2n) return candidates;
      segments.push({ ...segment, fileSize });
    }
  }
  for (const segment of segments) {
    candidates.push(
      ...(yield* inspectSegment(
        segment.offset,
        segment.virtualAddress,
        segment.fileSize,
      )),
    );
    if (candidates.length >= MAX_CANDIDATES) return candidates;
  }
  return candidates;
}

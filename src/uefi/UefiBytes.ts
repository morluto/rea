import { Buffer } from "node:buffer";

export const hexOffset = (value: number): string => `0x${value.toString(16)}`;

export interface ScanRegion {
  readonly buffer: Buffer;
  readonly start: number;
  readonly end: number;
  readonly origin: number;
  readonly sourceStream?: string;
}

export function imageRegion(
  buffer: Buffer,
  start: number,
  end: number,
): ScanRegion {
  const clampedStart = Math.max(0, Math.min(start, buffer.length));
  const clampedEnd = Math.max(clampedStart, Math.min(end, buffer.length));
  return { buffer, start: clampedStart, end: clampedEnd, origin: clampedStart };
}

export function absoluteOffset(
  region: ScanRegion,
  localOffset: number,
): number {
  return region.origin + (localOffset - region.start);
}

export function localOffsetOf(
  region: ScanRegion,
  absoluteAddress: number,
): number {
  return absoluteAddress - region.origin + region.start;
}

export function sliceRegion(
  region: ScanRegion,
  absoluteStart: number,
  length: number,
): Buffer | null {
  const local = absoluteStart - region.origin + region.start;
  if (
    absoluteStart < region.origin ||
    local < region.start ||
    local + length > region.end
  ) {
    return null;
  }
  return region.buffer.subarray(local, local + length);
}

export function alignUp(value: number, alignment: number): number {
  if (alignment <= 1) {
    return Math.max(0, value);
  }
  return Math.ceil(value / alignment) * alignment;
}

export function isWindowUniform(
  buffer: Buffer,
  start: number,
  end: number,
  byte: number,
): boolean {
  const boundedStart = Math.max(0, start);
  const boundedEnd = Math.min(end, buffer.length);
  if (boundedStart >= boundedEnd) {
    return false;
  }
  let index = boundedStart;
  const unrolledEnd = boundedEnd - 7;
  while (index < unrolledEnd) {
    if (
      buffer[index] !== byte ||
      buffer[index + 1] !== byte ||
      buffer[index + 2] !== byte ||
      buffer[index + 3] !== byte ||
      buffer[index + 4] !== byte ||
      buffer[index + 5] !== byte ||
      buffer[index + 6] !== byte ||
      buffer[index + 7] !== byte
    ) {
      return false;
    }
    index += 8;
  }
  for (; index < boundedEnd; index += 1) {
    if (buffer[index] !== byte) {
      return false;
    }
  }
  return true;
}

export function nonErasedRangesOutside(
  buffer: Buffer,
  covered: readonly (readonly [start: number, length: number])[],
): readonly { readonly start: number; readonly end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let mappedThrough = 0;
  const note = (start: number, end: number): void => {
    if (
      end > start &&
      !isWindowUniform(buffer, start, end, 0xff) &&
      !isWindowUniform(buffer, start, end, 0x00)
    )
      ranges.push({ start, end });
  };
  for (const [start, length] of [...covered].sort(
    (left, right) => left[0] - right[0],
  )) {
    note(mappedThrough, Math.min(start, buffer.length));
    mappedThrough = Math.max(
      mappedThrough,
      Math.min(start + length, buffer.length),
    );
  }
  note(mappedThrough, buffer.length);
  return ranges;
}

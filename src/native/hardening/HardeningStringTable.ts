export const MAX_RETAINED_STRING_TABLE_BYTES = 16 * 1024 * 1024;

interface LoadedSpan {
  readonly start: number;
  readonly end: number;
}

export class HardeningStringTable {
  readonly #start: number;
  readonly #retained: Buffer | null;
  #loaded: LoadedSpan[] = [];
  #unretained: Buffer = Buffer.alloc(0);

  constructor(start: number, size: number) {
    this.#start = start;
    this.#retained =
      size <= MAX_RETAINED_STRING_TABLE_BYTES ? Buffer.alloc(size) : null;
  }

  missing(position: number, length: number): LoadedSpan[] {
    const end = position + length;
    if (this.#retained === null) return [{ start: position, end }];
    const gaps: LoadedSpan[] = [];
    let next = position;
    for (const span of this.#loaded) {
      if (span.end <= next) continue;
      if (span.start >= end) break;
      if (span.start > next) gaps.push({ start: next, end: span.start });
      next = span.end;
    }
    if (next < end) gaps.push({ start: next, end });
    return gaps;
  }

  store(position: number, bytes: Buffer): void {
    if (this.#retained === null) {
      this.#unretained = bytes;
      return;
    }
    bytes.copy(this.#retained, position - this.#start);
    const merged: LoadedSpan[] = [];
    for (const span of [
      ...this.#loaded,
      { start: position, end: position + bytes.length },
    ].sort((left, right) => left.start - right.start)) {
      const last = merged.at(-1);
      if (last !== undefined && span.start <= last.end)
        merged[merged.length - 1] = {
          start: last.start,
          end: Math.max(last.end, span.end),
        };
      else merged.push(span);
    }
    this.#loaded = merged;
  }

  window(position: number, length: number): Buffer {
    if (this.#retained === null) return this.#unretained;
    const at = position - this.#start;
    return this.#retained.subarray(at, at + length);
  }
}

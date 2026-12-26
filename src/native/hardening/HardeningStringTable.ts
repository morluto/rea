interface LoadedSpan {
  readonly start: number;
  readonly end: number;
}

export class HardeningStringTable {
  readonly #start: number;
  readonly #bytes: Buffer;
  #loaded: LoadedSpan[] = [];

  constructor(start: number, size: number) {
    this.#start = start;
    this.#bytes = Buffer.alloc(size);
  }

  missing(position: number, length: number): LoadedSpan[] {
    const end = position + length;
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
    bytes.copy(this.#bytes, position - this.#start);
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
    const at = position - this.#start;
    return this.#bytes.subarray(at, at + length);
  }
}

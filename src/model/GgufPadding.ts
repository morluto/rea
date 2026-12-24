export interface GgufPaddingRange {
  readonly start: number;
  readonly end: number;
}

export class GgufPaddingCheck {
  #next = 0;
  #nonzero = 0;
  #first: number | null = null;

  constructor(readonly ranges: readonly GgufPaddingRange[]) {}

  observe(bytes: Uint8Array, offset: number): void {
    const end = offset + bytes.length;
    for (;;) {
      const range = this.ranges[this.#next];
      if (range === undefined) return;
      const stop = Math.min(range.end, end);
      for (let at = Math.max(range.start, offset); at < stop; at++) {
        if (bytes[at - offset] === 0) continue;
        this.#first ??= at;
        this.#nonzero++;
      }
      if (range.end > end) return;
      this.#next++;
    }
  }

  get nonzeroBytes(): number {
    return this.#nonzero;
  }

  get limitations(): string[] {
    const bound = this.#next < this.ranges.length ? "At least " : "";
    return this.#first === null
      ? []
      : [
          `${bound}${String(this.#nonzero)} nonzero byte(s) in GGUF alignment padding, the first at offset ${String(this.#first)}, were not decoded. GGUF pads with zero bytes.`,
        ];
  }
}

import type { BinaryReader } from "./binaryContainer.js";
import { ScriptStop } from "./swfScriptExpressions.js";

export class AbcCursor {
  offset = 0;
  constructor(readonly reader: BinaryReader) {}

  byte(): number {
    return this.reader.u8(this.offset++);
  }

  readDebug(op: 0xef | 0xf0 | 0xf1, strings: readonly string[]): void {
    if (op === 0xef) {
      if (this.byte() === 1) this.index(strings, false);
      else this.uint();
      this.byte();
      this.uint();
    } else if (op === 0xf0) this.uint();
    else this.index(strings, false);
  }

  skipDebug(strings: readonly string[], end = this.reader.bytes.length) {
    while (this.offset < end) {
      const op = this.reader.bytes[this.offset];
      if (op !== 0xef && op !== 0xf0 && op !== 0xf1) return;
      this.offset++;
      this.readDebug(op, strings);
      if (this.offset > end) throw new ScriptStop("malformed", end);
    }
  }

  signedShort(): number {
    const raw = this.uint(32);
    const value = (raw << 16) >> 16;
    if (raw >= 2 ** 30 && value >>> 0 !== raw)
      throw new ScriptStop("malformed", this.offset - 1);
    return value;
  }

  signed24(): number {
    const raw = this.byte() | (this.byte() << 8) | (this.byte() << 16);
    return (raw << 8) >> 8;
  }

  branchTarget(): number {
    const delta = this.signed24();
    return this.offset + delta;
  }

  take(length: number): Buffer {
    const data = this.reader.range(this.offset, length, "ABC field");
    this.offset += length;
    return data;
  }

  uint(bits: 30 | 32 = 30): number {
    let value = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const b = this.byte();
      value += (b & 0x7f) * 2 ** shift;
      if (value >= 2 ** bits)
        throw new ScriptStop("malformed", this.offset - 1);
      if (b < 0x80) return value;
    }
    throw new ScriptStop("malformed", this.offset - 1);
  }

  index<T>(entries: readonly T[], allowZero = true): T {
    const id = this.uint();
    if (!allowZero && id === 0) throw new ScriptStop("malformed", this.offset);
    const entry = entries[id];
    if (entry === undefined) throw new ScriptStop("malformed", this.offset);
    return entry;
  }

  repeat(count: number, read: (i: number) => void): void {
    if (count > this.reader.bytes.length - this.offset)
      throw new ScriptStop("malformed", this.offset);
    for (let i = 0; i < count; i++) read(i);
  }
}

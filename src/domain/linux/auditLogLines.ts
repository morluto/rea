import { ok, type Result } from "../result.js";

/** Frame LF-delimited records without decoding or retaining an oversized line. */
export abstract class AuditLogLines {
  readonly #segments: Buffer[] = [];
  // not-an-allowance: the observed line length includes bytes discarded after overflow.
  #pendingBytes = 0;
  #lineNumber = 0;
  // not-an-allowance: observed length of the final unterminated record.
  #trailingBytes = 0;

  constructor(protected readonly maxLineBytes: number) {}

  protected get lineNumber(): number {
    return this.#lineNumber;
  }

  protected get trailingBytes(): number {
    return this.#trailingBytes;
  }

  protected abstract acceptLine(line: Buffer): void;
  protected abstract skipOversizedLine(length: number): void;

  write(chunk: Uint8Array): Result<void, never> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x0a) continue;
      this.#append(bytes.subarray(start, index));
      this.#finishLine();
      start = index + 1;
    }
    if (start < bytes.length) this.#append(bytes.subarray(start));
    return ok(undefined);
  }

  protected finishPendingLine(): void {
    if (this.#pendingBytes > 0) {
      this.#trailingBytes = this.#pendingBytes;
      this.#finishLine();
    }
  }

  #append(segment: Buffer): void {
    this.#pendingBytes += segment.length;
    if (this.#pendingBytes > this.maxLineBytes) this.#segments.length = 0;
    else if (segment.length > 0) this.#segments.push(Buffer.from(segment));
  }

  #finishLine(): void {
    this.#lineNumber += 1;
    const length = this.#pendingBytes;
    this.#pendingBytes = 0;
    if (length > this.maxLineBytes) {
      this.skipOversizedLine(length);
      return;
    }
    const line = Buffer.concat(this.#segments, length);
    this.#segments.length = 0;
    this.acceptLine(line);
  }
}

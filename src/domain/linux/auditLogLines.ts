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

  /** Consume the line synchronously; it can borrow bytes from the current chunk. */
  protected abstract acceptLine(line: Buffer): void;
  protected abstract skipOversizedLine(length: number): void;

  write(chunk: Uint8Array): Result<void, never> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    for (
      let end = bytes.indexOf(0x0a);
      end !== -1;
      end = bytes.indexOf(0x0a, start)
    ) {
      this.#finishLine(bytes.subarray(start, end));
      start = end + 1;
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

  #finishLine(lastSegment?: Buffer): void {
    this.#lineNumber += 1;
    const length = this.#pendingBytes + (lastSegment?.length ?? 0);
    this.#pendingBytes = 0;
    if (length > this.maxLineBytes) {
      this.#segments.length = 0;
      this.skipOversizedLine(length);
      return;
    }
    if (this.#segments.length === 0 && lastSegment !== undefined) {
      this.acceptLine(lastSegment);
      return;
    }
    if (lastSegment !== undefined) this.#segments.push(lastSegment);
    const line = Buffer.concat(this.#segments, length);
    this.#segments.length = 0;
    this.acceptLine(line);
  }
}

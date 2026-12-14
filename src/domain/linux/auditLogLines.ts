import type { RegionDecodeFailure } from "../firmware/regionDecoder.js";
import { err, ok, type Result } from "../result.js";

/** Check the declared file size before creating a log scanner. */
export const auditLogFileSizeLimit = (size: number, maxBytes: number) =>
  Number.isSafeInteger(size) && size >= 0 && size <= maxBytes
    ? undefined
    : err<RegionDecodeFailure>({
        kind: "limit",
        message: `file is ${String(size)} bytes, exceeding the fixed ${String(maxBytes)}-byte (${String(maxBytes / 1024 ** 3)} GiB) ceiling`,
        boundary: "file-size",
      });

/** Refuse a completed audit log with no records of its declared format. */
export const malformedAuditLog = (message: string) =>
  err<RegionDecodeFailure>({ kind: "malformed", message });

/** Frame LF-delimited records without decoding or retaining an oversized line. */
export abstract class AuditLogLines {
  readonly #segments: Buffer[] = [];
  // not-an-allowance: the observed line length includes bytes discarded after overflow.
  #pendingBytes = 0;
  #lineNumber = 0;
  #nextLineOffset = 0;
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
  protected abstract acceptLine(line: Buffer, offset: number): void;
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
    const offset = this.#nextLineOffset;
    // Count even discarded bytes. Only the unterminated final line lacks an LF.
    this.#nextLineOffset += length + (lastSegment === undefined ? 0 : 1);
    if (length > this.maxLineBytes) {
      this.#segments.length = 0;
      this.skipOversizedLine(length);
      return;
    }
    if (this.#segments.length === 0 && lastSegment !== undefined) {
      this.acceptLine(lastSegment, offset);
      return;
    }
    if (lastSegment !== undefined) this.#segments.push(lastSegment);
    const line = Buffer.concat(this.#segments, length);
    this.#segments.length = 0;
    this.acceptLine(line, offset);
  }
}

import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import { malformedInput, ParseFailureError } from "../domain/parseFailure.js";
import { err, ok, type Result } from "../domain/result.js";

/**
 * One line, or the unterminated tail, reached the caller's byte ceiling: a
 * `limit` parse failure that also keeps the bytes observed when framing
 * stopped, which the transport error reports.
 */
export class Utf8NdjsonOversizeError extends ParseFailureError<"limit"> {
  constructor(
    readonly maximumBytes: number,
    readonly observedBytes: number,
    readonly boundary: "line" | "tail" = "line",
  ) {
    super({
      kind: "limit",
      format: "ndjson",
      detail: `NDJSON line reached ${String(observedBytes)} bytes, above the ${String(maximumBytes)}-byte line limit`,
      limit: { name: "ndjson-line-bytes", maximum: maximumBytes },
    });
    this.name = "Utf8NdjsonOversizeError";
  }
}

/**
 * A line, or why framing stopped: bytes that are not UTF-8, or a line above
 * the ceiling. Failures are values, so they cannot be confused with a
 * consumer's exception.
 */
type Utf8NdjsonLine = Result<
  string,
  ParseFailureError<"malformed"> | Utf8NdjsonOversizeError
>;

/**
 * Frame socket bytes before decoding, so later malformed frames cannot erase
 * earlier lines. Every line is bounded: `maxLineBytes` is read on each push so
 * a runtime setting change applies to the next chunk.
 */
export class Utf8NdjsonLineBuffer {
  #buffer: Buffer = Buffer.alloc(0);
  #fragment = Buffer.alloc(0);
  #fragmentBytes = 0;
  #nextNewline = -1;
  readonly #maxLineBytes: () => number;
  readonly #decoder = strictUtf8Decoder("preserve");

  constructor(maxLineBytes: () => number) {
    this.#maxLineBytes = maxLineBytes;
  }

  /**
   * Yield each complete trimmed nonblank line; preserve unconsumed lines on
   * early return. A line that is not UTF-8 is yielded as a failure and ends
   * the iteration. A line or the tail still waiting for its LF above the
   * ceiling is yielded as `Utf8NdjsonOversizeError`, after discarding every
   * buffered byte, and ends the iteration.
   * This bridge projection trims U+FEFF and other ECMAScript whitespace.
   * Exact JSON parsers use `pushRaw` to keep the decoded line intact.
   */
  *push(chunk: Buffer): Generator<Utf8NdjsonLine> {
    for (const line of this.pushRaw(chunk)) {
      if (!line.ok) {
        yield line;
        return;
      }
      const trimmed = line.value.trim();
      if (trimmed.length > 0) yield ok(trimmed);
    }
  }

  /** Deliver exact decoded lines, including blanks and leading U+FEFF. */
  *pushRaw(chunk: Buffer): Generator<Utf8NdjsonLine> {
    const maximumBytes = this.#maxLineBytes();
    if (!chunk.includes(10) && this.#nextNewline < 0) {
      const offset = this.#fragmentBytes;
      this.#fragmentBytes += chunk.length;
      const refused = this.#refuseTail(maximumBytes);
      if (refused !== undefined) {
        yield err(refused);
        return;
      }
      // Grow owned storage geometrically instead of retaining a view per read.
      if (this.#fragmentBytes > this.#fragment.length) {
        const capacity = Math.max(
          this.#fragmentBytes,
          Math.min(
            maximumBytes - this.#buffer.length,
            this.#fragment.length * 2,
          ),
        );
        const grown = Buffer.allocUnsafeSlow(capacity);
        this.#fragment.copy(grown, 0, 0, offset);
        this.#fragment = grown;
      }
      chunk.copy(this.#fragment, offset);
      return;
    }
    this.#buffer =
      this.pendingBytes === 0
        ? chunk
        : Buffer.concat([
            this.#buffer,
            this.#fragment.subarray(0, this.#fragmentBytes),
            chunk,
          ]);
    this.#fragment = Buffer.alloc(0);
    this.#fragmentBytes = 0;
    if (this.#nextNewline < 0) this.#nextNewline = this.#buffer.indexOf(10);
    while (this.#nextNewline >= 0) {
      if (this.#nextNewline > maximumBytes) {
        const observedBytes = this.#nextNewline;
        this.reset();
        yield err(new Utf8NdjsonOversizeError(maximumBytes, observedBytes));
        return;
      }
      const encodedLine = this.#buffer.subarray(0, this.#nextNewline);
      const rest = this.#buffer.subarray(this.#nextNewline + 1);
      // An empty view would keep the drained frame's allocation for the session.
      this.#buffer = rest.length === 0 ? Buffer.alloc(0) : rest;
      this.#nextNewline = this.#buffer.indexOf(10);
      const line = this.#decode(encodedLine);
      if (!line.ok) {
        this.#buffer = Buffer.from(rest);
        yield line;
        return;
      }
      // A consumer may return the iterator and immediately reuse its input.
      // Only detach on interruption, never once per line in a normal drain.
      let resumed = false;
      try {
        yield line;
        resumed = true;
      } finally {
        if (!resumed && this.#buffer === rest) this.#buffer = Buffer.from(rest);
      }
    }
    const refused = this.#refuseTail(maximumBytes);
    if (refused !== undefined) {
      yield err(refused);
      return;
    }
    // A single input chunk can still alias the tail after a full drain.
    if (
      this.#buffer.length > 0 &&
      (this.#buffer.buffer === chunk.buffer ||
        this.#buffer.buffer.byteLength >
          Math.max(Buffer.poolSize, 2 * this.#buffer.length))
    ) {
      const tail = Buffer.allocUnsafeSlow(this.#buffer.length);
      this.#buffer.copy(tail);
      this.#buffer = tail;
    }
  }

  /** Validate the unfinished tail at EOF without treating it as a complete response. */
  finish(): Result<null, ParseFailureError<"malformed">> {
    const raw =
      this.#fragmentBytes === 0
        ? this.#buffer
        : Buffer.concat([
            this.#buffer,
            this.#fragment.subarray(0, this.#fragmentBytes),
          ]);
    const tail = this.#decode(raw);
    return tail.ok ? ok(null) : tail;
  }

  #refuseTail(maximumBytes: number): Utf8NdjsonOversizeError | undefined {
    const pendingBytes = this.pendingBytes;
    if (this.#nextNewline >= 0 || pendingBytes <= maximumBytes)
      return undefined;
    // Drop the refused bytes rather than retaining them until reconnect.
    this.reset();
    return new Utf8NdjsonOversizeError(maximumBytes, pendingBytes, "tail");
  }

  #decode(bytes: Buffer): Result<string, ParseFailureError<"malformed">> {
    try {
      return ok(this.#decoder.decode(bytes));
    } catch (cause: unknown) {
      if (!(cause instanceof TypeError)) throw cause;
      return err(
        malformedInput("ndjson", "NDJSON frame is not valid UTF-8", { cause }),
      );
    }
  }

  reset(): void {
    this.#buffer = Buffer.alloc(0);
    this.#fragment = Buffer.alloc(0);
    this.#fragmentBytes = 0;
    this.#nextNewline = -1;
  }

  get pendingBytes(): number {
    return this.#buffer.length + this.#fragmentBytes;
  }

  /** Bytes still held after complete lines are removed. An empty tail keeps no drained frame. */
  retainedTail(): {
    readonly pendingBytes: number;
    readonly backingBytes: number;
  } {
    const pendingBytes = this.pendingBytes;
    const backingBytes =
      this.#buffer.buffer.byteLength + this.#fragment.buffer.byteLength;
    return { pendingBytes, backingBytes };
  }
}

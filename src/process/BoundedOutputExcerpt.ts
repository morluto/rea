import { isUtf8 } from "node:buffer";

const EMPTY_BUFFER = Buffer.alloc(0);

/** Byte-bounded head and tail diagnostics, decoded after stream chunks are joined. */
export class BoundedOutputExcerpt {
  #head: Buffer | undefined;
  #headBytes = 0;
  #tailRing: Buffer | undefined;
  #tailStart = 0;
  #tailLength = 0;
  // not-an-allowance: observed byte total, compared with the limit only to report truncation.
  #total = 0;
  readonly #headLimit: number;
  readonly #ringCapacity: number;

  constructor(readonly limit: number) {
    this.#headLimit = Math.ceil(limit / 2);
    // Retain three bytes of lookbehind to validate a UTF-8 scalar across
    // the tail cut. These bytes never increase the displayed budget.
    const tailLimit = limit - this.#headLimit;
    this.#ringCapacity = tailLimit === 0 ? 0 : tailLimit + 3;
  }

  append(chunk: Buffer): void {
    this.#total += chunk.byteLength;
    const headCount = Math.min(
      chunk.byteLength,
      this.#headLimit - this.#headBytes,
    );
    if (headCount > 0) {
      const required = this.#headBytes + headCount;
      if (!this.#head || this.#head.length < required) {
        const capacity = Math.min(
          this.#headLimit,
          Math.max(required, (this.#head?.length ?? 0) * 2),
        );
        const next = Buffer.allocUnsafe(capacity);
        this.#head?.copy(next, 0, 0, this.#headBytes);
        this.#head = next;
      }
      chunk.copy(this.#head, this.#headBytes, 0, headCount);
      this.#headBytes += headCount;
    }
    const rest = chunk.subarray(headCount);
    if (rest.byteLength > 0 && this.#ringCapacity > 0) this.#appendTail(rest);
  }

  #appendTail(rest: Buffer): void {
    const retained =
      rest.byteLength > this.#ringCapacity
        ? rest.subarray(rest.byteLength - this.#ringCapacity)
        : rest;
    const ring = (this.#tailRing ??= Buffer.allocUnsafe(this.#ringCapacity));
    if (retained.byteLength === this.#ringCapacity) {
      retained.copy(ring, 0);
      this.#tailStart = 0;
      this.#tailLength = this.#ringCapacity;
      return;
    }
    const writeAt = (this.#tailStart + this.#tailLength) % this.#ringCapacity;
    const firstWrite = Math.min(
      retained.byteLength,
      this.#ringCapacity - writeAt,
    );
    retained.copy(ring, writeAt, 0, firstWrite);
    if (firstWrite < retained.byteLength) retained.copy(ring, 0, firstWrite);
    const total = this.#tailLength + retained.byteLength;
    if (total <= this.#ringCapacity) {
      this.#tailLength = total;
      return;
    }
    this.#tailStart =
      (this.#tailStart + (total - this.#ringCapacity)) % this.#ringCapacity;
    this.#tailLength = this.#ringCapacity;
  }

  #headBuffer(): Buffer {
    return this.#head?.subarray(0, this.#headBytes) ?? EMPTY_BUFFER;
  }

  #tailBuffer(): Buffer {
    if (this.#tailRing === undefined || this.#tailLength === 0)
      return EMPTY_BUFFER;
    if (this.#tailStart === 0)
      return this.#tailRing.subarray(0, this.#tailLength);
    const firstLen = Math.min(
      this.#tailLength,
      this.#ringCapacity - this.#tailStart,
    );
    if (firstLen === this.#tailLength)
      return this.#tailRing.subarray(
        this.#tailStart,
        this.#tailStart + firstLen,
      );
    const joined = Buffer.allocUnsafe(this.#tailLength);
    this.#tailRing.copy(joined, 0, this.#tailStart, this.#tailStart + firstLen);
    this.#tailRing.copy(joined, firstLen, 0, this.#tailLength - firstLen);
    return joined;
  }

  get truncated(): boolean {
    return this.#total > this.limit;
  }

  get text(): string {
    const headBytes = this.#headBuffer();
    if (!this.truncated && this.#tailLength === 0)
      return headBytes.toString("utf8");
    const tailBytes = this.#tailBuffer();
    if (!this.truncated)
      return Buffer.concat([headBytes, tailBytes]).toString("utf8");

    const head = decodeTruncatedHead(headBytes);
    const tailLimit = this.limit - this.#headLimit;
    // A single character can span both cuts when very little was omitted.
    const context =
      tailBytes.length < this.#ringCapacity
        ? Buffer.concat([headBytes.subarray(-3), tailBytes])
        : tailBytes;
    return `${head} … [output omitted] … ${decodeTruncatedTail(context, tailLimit)}`;
  }
}

const decodeTruncatedTail = (bytes: Buffer, limit: number): string => {
  const cut = bytes.length - limit;
  // Only skip continuation bytes belonging to a complete, valid scalar.
  // A stray continuation immediately after that scalar is still evidence.
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start--) {
    const lead = bytes[start]!;
    if ((lead & 0xc0) === 0x80) continue;
    const end = start + utf8Width(lead);
    if (end > cut && end <= bytes.length && isUtf8(bytes.subarray(start, end)))
      return bytes.toString("utf8", end);
    break;
  }
  return bytes.toString("utf8", cut);
};

/** Omit only a suffix that could still form a valid UTF-8 code point. */
const decodeTruncatedHead = (bytes: Buffer): string => {
  let start = bytes.length - 1;
  while (
    start >= 0 &&
    bytes.length - start < 4 &&
    (bytes[start]! & 0xc0) === 0x80
  )
    start -= 1;
  const first = bytes[start];
  if (first === undefined) return bytes.toString("utf8");
  const width = utf8Width(first);
  const second = bytes[start + 1];
  // Exclude overlong encodings, surrogates and values beyond U+10FFFF.
  const minimumSecond = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const maximumSecond = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  const incomplete =
    bytes.length - start < width &&
    (second === undefined ||
      (second >= minimumSecond && second <= maximumSecond));
  return bytes.toString("utf8", 0, incomplete ? start : bytes.length);
};

const utf8Width = (first: number): number =>
  first >= 0xc2 && first <= 0xdf
    ? 2
    : first >= 0xe0 && first <= 0xef
      ? 3
      : first >= 0xf0 && first <= 0xf4
        ? 4
        : 0;

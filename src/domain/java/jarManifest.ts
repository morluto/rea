export const JDK_DEFAULT_MAX_MANIFEST_BYTES = 16_000_000;

const MANIFEST_NAME = "meta-inf/manifest.mf";

const asciiLower = (code: number): number =>
  code >= 0x41 && code <= 0x5a ? code | 0x20 : code;

export const isJarManifestName = (storedName: Uint8Array): boolean =>
  storedName.length === MANIFEST_NAME.length &&
  storedName.every(
    (byte, index) => asciiLower(byte) === MANIFEST_NAME.charCodeAt(index),
  );

const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const COLON = 0x3a;

const PATTERN = Uint8Array.from("MULTI-RELEASE: TRUE", (c) => c.charCodeAt(0));
const LAST_OCCURRENCE = new Uint8Array(65);
for (const [c, shift] of [
  ["M", 1],
  ["I", 5],
  ["-", 6],
  ["L", 9],
  ["A", 11],
  ["S", 12],
  [":", 14],
  [" ", 15],
  ["T", 16],
  ["R", 17],
  ["U", 18],
  ["E", 19],
] as const)
  LAST_OCCURRENCE[c.charCodeAt(0) - 32] = shift;
const GOOD_SUFFIX = Uint8Array.from({ length: 19 }, (_, j) =>
  j === 17 ? 6 : j === 18 ? 1 : 19,
);

const containsMultiReleaseTrue = (b: Uint8Array): boolean => {
  const len = PATTERN.length;
  const last = b.length - len;
  let i = 0;
  next: while (i <= last) {
    for (let j = len - 1; j >= 0; j--) {
      let c = b[i + j]!;
      if (c >= 0x20 && c <= 0x7a) {
        if (c >= 0x61) c -= 32;
        if (c !== PATTERN[j]) {
          i += Math.max(j + 1 - LAST_OCCURRENCE[c - 32]!, GOOD_SUFFIX[j]!);
          continue next;
        }
      } else {
        i += len;
        continue next;
      }
    }
    return true;
  }
  return false;
};

class ManifestLineReader {
  static readonly #fillBytes = 8192;
  #pos = 0;
  #count = 0;

  constructor(private readonly bytes: Uint8Array) {}

  #fill(): void {
    this.#count = Math.min(
      this.#pos + ManifestLineReader.#fillBytes,
      this.bytes.length,
    );
  }

  readLine(line: Uint8Array): number {
    const buf = this.bytes;
    const len = line.length;
    let off = 0;
    let total = 0;
    while (total < len) {
      let avail = this.#count - this.#pos;
      if (avail <= 0) {
        this.#fill();
        avail = this.#count - this.#pos;

        if (avail <= 0) return -1;
      }
      const maxpos = this.#pos + Math.min(len - total, avail);
      let tpos = this.#pos;
      let c = 0;
      while (tpos < maxpos) {
        c = buf[tpos++]!;
        if (c === LF || c === CR) break;
      }
      if (c === CR && tpos < maxpos && buf[tpos] === LF) tpos++;
      line.set(buf.subarray(this.#pos, tpos), off);
      off += tpos - this.#pos;
      total += tpos - this.#pos;
      this.#pos = tpos;
      c = buf[tpos - 1]!;
      if (c === LF) break;
      if (c === CR) {
        if (this.#count === this.#pos) {
          this.#fill();
          if (this.#pos < this.#count && buf[this.#pos] === LF) {
            if (total < len) {
              line[off++] = LF;
              total++;
            } else line[off - 1] = LF;
            this.#pos++;
          }
        }
        break;
      }
    }
    return total;
  }

  peek(): number {
    if (this.#pos === this.#count) this.#fill();
    return this.#pos === this.#count ? -1 : this.bytes[this.#pos]!;
  }
}

const isValidAttributeName = (name: Uint8Array): boolean =>
  name.length >= 1 &&
  name.length <= 70 &&
  name.every(
    (c) =>
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x5f ||
      c === 0x2d,
  );

const asciiEqualsIgnoreCase = (bytes: Uint8Array, lower: string): boolean =>
  bytes.length === lower.length &&
  bytes.every((c, i) => asciiLower(c) === lower.charCodeAt(i));

class TrueValueMatcher {
  #matched = 0;
  #possible = true;

  feed(bytes: Uint8Array, from: number, to: number): void {
    for (let at = from; at < to; at++) {
      const byte = bytes[at]!;
      if (
        !this.#possible ||
        this.#matched >= 4 ||
        asciiLower(byte) !== "true".charCodeAt(this.#matched)
      ) {
        this.#possible = false;
        return;
      }
      this.#matched++;
    }
  }

  get isTrue(): boolean {
    return this.#possible && this.#matched === 4;
  }
}

const mainSectionMultiRelease = (bytes: Uint8Array): boolean | undefined => {
  const reader = new ManifestLineReader(bytes);
  const line = new Uint8Array(512);
  let name: Uint8Array | undefined;

  let value: TrueValueMatcher | undefined;
  let multiRelease = false;
  for (;;) {
    let len = reader.readLine(line);
    if (len === -1) break;
    const terminator = line[--len];

    if (terminator !== LF && terminator !== CR) return undefined;
    if (len > 0 && line[len - 1] === CR) len--;
    if (len === 0) break;
    if (line[0] === SPACE) {
      if (name === undefined) return undefined;
      value?.feed(line, 1, len);
      if (reader.peek() === SPACE) continue;
    } else {
      let i = 0;
      for (;;) {
        if (line[i++] === COLON) break;
        if (i >= len) return undefined;
      }
      if (line[i++] !== SPACE) return undefined;
      name = line.slice(0, i - 2);
      value = asciiEqualsIgnoreCase(name, "multi-release")
        ? new TrueValueMatcher()
        : undefined;
      value?.feed(line, i, len);
      if (reader.peek() === SPACE) continue;
    }
    if (!isValidAttributeName(name)) return undefined;

    if (value !== undefined) multiRelease = value.isTrue;
  }
  return multiRelease;
};

export const parseJarMultiRelease = (
  bytes: Uint8Array,
): boolean | undefined => {
  const multiRelease = mainSectionMultiRelease(bytes);
  return multiRelease === true ? containsMultiReleaseTrue(bytes) : multiRelease;
};

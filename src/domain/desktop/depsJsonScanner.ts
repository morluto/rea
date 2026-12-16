import { err, ok, type Result } from "../result.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";

export type DotnetDepsParseError =
  | { readonly kind: "malformed"; readonly message: string }
  | { readonly kind: "limit"; readonly message: string };

const SCHEMA_DEPTH_ALLOWANCE = 6;
const STACK_FRAME_BYTES = 64;

const SIMPLE_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x22, '"'],
  [0x5c, "\\"],
  [0x2f, "/"],
  [0x62, "\b"],
  [0x66, "\f"],
  [0x6e, "\n"],
  [0x72, "\r"],
  [0x74, "\t"],
]);

const isJsonWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

const isHexDigit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) ||
  (code >= 0x41 && code <= 0x46) ||
  (code >= 0x61 && code <= 0x66);

const isAsciiDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

export const limitFailure = (
  maxRetainedBytes: number | undefined,
  reason = ".deps.json manifest metadata exceeds the retained metadata budget",
): DotnetDepsParseError => {
  const budgetNote =
    maxRetainedBytes === undefined
      ? ""
      : ` (${maxRetainedBytes} bytes retained allowance)`;
  return {
    kind: "limit",
    message: `${reason}${budgetNote}; reduce retained manifest entries or inspect a narrower directory with fewer entries.`,
  };
};

export const malformedJson = (detail: string): DotnetDepsParseError => ({
  kind: "malformed",
  message: `Invalid .deps.json JSON: ${detail}`,
});

export interface BudgetState {
  readonly maxRetainedBytes: number | undefined;
  readonly retainedBytes: number;
}

export const remainingBudgetForDepth = (
  state: BudgetState,
  depth: number,
): number | undefined => {
  if (state.maxRetainedBytes === undefined) return undefined;
  const transient =
    Math.max(0, depth - SCHEMA_DEPTH_ALLOWANCE) * STACK_FRAME_BYTES;
  return state.maxRetainedBytes - state.retainedBytes - transient;
};

/**
 * Bounded RFC 8259 scanner over either a UTF-8 `Uint8Array` or UTF-16 `string`.
 * Skips unused subtrees without creating JS objects, arrays, or strings, and
 * enforces `BudgetState` before pushing stack frames or allocating string text.
 */
export class DepsJsonScanner {
  readonly #len: number;
  readonly #isBytes: boolean;
  #pos = 0; // not-an-allowance: Current byte or character offset in the source.

  constructor(
    private readonly source: string | Uint8Array,
    private readonly state: BudgetState,
  ) {
    this.#len = source.length;
    this.#isBytes = typeof source !== "string";
    // .NET's dependency reader accepts one leading UTF-8 preamble.
    if (typeof source === "string") {
      if (source.charCodeAt(0) === 0xfeff) this.#pos = 1;
    } else if (source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf) {
      this.#pos = 3;
    }
  }

  get atEnd(): boolean {
    return this.#pos >= this.#len;
  }

  #code(index: number): number {
    return typeof this.source === "string"
      ? this.source.charCodeAt(index)
      : this.source[index]!;
  }

  skipWhitespace(): void {
    while (this.#pos < this.#len && isJsonWhitespace(this.#code(this.#pos)))
      this.#pos++;
  }

  peek(): number {
    this.skipWhitespace();
    return this.#pos < this.#len ? this.#code(this.#pos) : -1;
  }

  #consumeAscii(ascii: string): boolean {
    if (this.#pos + ascii.length > this.#len) return false;
    for (let i = 0; i < ascii.length; i++) {
      if (this.#code(this.#pos + i) !== ascii.charCodeAt(i)) return false;
    }
    this.#pos += ascii.length;
    return true;
  }

  #checkDepth(depth: number): DotnetDepsParseError | undefined {
    const rem = remainingBudgetForDepth(this.state, depth);
    return rem !== undefined && rem < 0
      ? limitFailure(
          this.state.maxRetainedBytes,
          `.deps.json manifest nesting depth ${depth} exceeds the retained metadata budget (${STACK_FRAME_BYTES} B per frame beyond schema depth ${SCHEMA_DEPTH_ALLOWANCE})`,
        )
      : undefined;
  }

  #slicePlain(start: number, end: number): string {
    if (typeof this.source === "string") return this.source.slice(start, end);
    return decodeStrictUtf8(this.source.subarray(start, end), "preserve");
  }

  #readEscape(): Result<string, DotnetDepsParseError> {
    if (this.#pos >= this.#len)
      return err(malformedJson("Unterminated escape in JSON string"));
    const esc = this.#code(this.#pos);
    const simple = SIMPLE_ESCAPES.get(esc);
    if (simple !== undefined) {
      this.#pos++;
      return ok(simple);
    }
    if (esc !== 0x75) return err(malformedJson("Invalid JSON escape sequence"));
    if (this.#pos + 4 >= this.#len)
      return err(malformedJson("Incomplete \\uXXXX escape"));
    let unit = 0;
    for (let i = 1; i <= 4; i++) {
      const h = this.#code(this.#pos + i);
      if (!isHexDigit(h))
        return err(malformedJson("Invalid hex digit in \\uXXXX escape"));
      unit = (unit << 4) | (h <= 0x39 ? h - 0x30 : (h | 0x20) - 0x61 + 10);
    }
    this.#pos += 5;
    return ok(String.fromCharCode(unit));
  }

  #utf16UnitsForCode(c: number): number {
    if (!this.#isBytes || c < 0x80 || (c >= 0xc0 && c < 0xf0)) return 1;
    return c >= 0xf0 ? 2 : 0;
  }

  #scanStringToken(
    depth: number,
    maxCodeUnits: number | undefined,
    materialize: boolean,
  ): Result<string, DotnetDepsParseError> {
    if (this.#pos >= this.#len || this.#code(this.#pos) !== 0x22)
      return err(malformedJson("Expected JSON string"));
    this.#pos++;
    const contentStart = this.#pos;
    let spanStart = contentStart;
    let codeUnits = 0;
    let hasEscape = false;
    const parts: string[] = [];

    const checkCap = (add: number): DotnetDepsParseError | undefined => {
      if (add <= 0) return undefined;
      codeUnits += add;
      if (maxCodeUnits !== undefined && codeUnits > maxCodeUnits) {
        return limitFailure(
          this.state.maxRetainedBytes,
          ".deps.json manifest string exceeds the retained metadata budget",
        );
      }
      return undefined;
    };

    while (this.#pos < this.#len) {
      const c = this.#code(this.#pos);
      if (c === 0x22) {
        const end = this.#pos++;
        if (!materialize) return ok("");
        if (!hasEscape) return ok(this.#slicePlain(contentStart, end));
        if (spanStart < end) parts.push(this.#slicePlain(spanStart, end));
        return ok(parts.join(""));
      }
      if (c < 0x20)
        return err(malformedJson("Unescaped control character in JSON string"));
      if (c === 0x5c) {
        hasEscape = true;
        if (materialize && spanStart < this.#pos)
          parts.push(this.#slicePlain(spanStart, this.#pos));
        this.#pos++;
        const escRes = this.#readEscape();
        if (!escRes.ok) return escRes;
        const capErr = checkCap(1);
        if (capErr !== undefined) return err(capErr);
        if (materialize) parts.push(escRes.value);
        spanStart = this.#pos;
        continue;
      }
      const capErr = checkCap(this.#utf16UnitsForCode(c));
      if (capErr !== undefined) return err(capErr);
      this.#pos++;
    }
    return err(malformedJson("Unterminated JSON string"));
  }

  readString(
    depth: number,
    maxBytesForText = this.state.maxRetainedBytes,
  ): Result<string, DotnetDepsParseError> {
    const maxUnits =
      maxBytesForText === undefined
        ? undefined
        : Math.floor(maxBytesForText / 2);
    return this.#scanStringToken(depth, maxUnits, true);
  }

  /** Read property key only up to `maxLen` chars; longer keys skip without allocating. */
  readKnownKeyOrSkip(
    maxLen: number,
  ): Result<string | null, DotnetDepsParseError> {
    if (this.#pos >= this.#len || this.#code(this.#pos) !== 0x22)
      return err(malformedJson("Expected JSON object property key"));
    const saved = this.#pos;
    const skipped = this.#scanStringToken(0, undefined, false);
    if (!skipped.ok) return skipped;
    if (this.#pos - saved - 2 > maxLen * 6) return ok(null);
    this.#pos = saved;
    const keyRes = this.#scanStringToken(0, undefined, true);
    if (!keyRes.ok) return keyRes;
    return ok(keyRes.value.length <= maxLen ? keyRes.value : null);
  }

  #consumeDigits(): boolean {
    const start = this.#pos;
    while (this.#pos < this.#len && isAsciiDigit(this.#code(this.#pos)))
      this.#pos++;
    return this.#pos > start;
  }

  #skipNumber(): DotnetDepsParseError | undefined {
    if (this.#pos < this.#len && this.#code(this.#pos) === 0x2d) this.#pos++;
    const first = this.#pos < this.#len ? this.#code(this.#pos) : -1;
    if (first === 0x30) this.#pos++;
    else if (first >= 0x31 && first <= 0x39) {
      this.#pos++;
      this.#consumeDigits();
    } else return malformedJson("Invalid number");

    if (this.#pos < this.#len && this.#code(this.#pos) === 0x2e) {
      this.#pos++;
      if (!this.#consumeDigits()) return malformedJson("Invalid fraction");
    }
    const exp = this.#pos < this.#len ? this.#code(this.#pos) : -1;
    if (exp === 0x65 || exp === 0x45) {
      this.#pos++;
      const sign = this.#pos < this.#len ? this.#code(this.#pos) : -1;
      if (sign === 0x2b || sign === 0x2d) this.#pos++;
      if (!this.#consumeDigits()) return malformedJson("Invalid exponent");
    }
    return undefined;
  }

  #stepScalarOrOpen(
    depth: number,
    stack: number[],
  ): DotnetDepsParseError | undefined {
    const ch = this.peek();
    if (ch === -1) return malformedJson("Unexpected end of JSON input");
    if (ch === 0x7b || ch === 0x5b) {
      const depthErr = this.#checkDepth(depth + 1);
      if (depthErr !== undefined) return depthErr;
      this.#pos++;
      stack.push(ch === 0x7b ? 2 : 0);
      return undefined;
    }
    if (ch === 0x22) {
      const s = this.#scanStringToken(0, undefined, false);
      return s.ok ? undefined : s.error;
    }
    if (ch === 0x74)
      return this.#consumeAscii("true")
        ? undefined
        : malformedJson("Invalid literal");
    if (ch === 0x66)
      return this.#consumeAscii("false")
        ? undefined
        : malformedJson("Invalid literal");
    if (ch === 0x6e)
      return this.#consumeAscii("null")
        ? undefined
        : malformedJson("Invalid literal");
    return ch === 0x2d || isAsciiDigit(ch)
      ? this.#skipNumber()
      : malformedJson("Unexpected JSON token");
  }

  /** Validate and skip any unused JSON subtree iteratively in O(depth) stack. */
  skipValue(startDepth: number): DotnetDepsParseError | undefined {
    const stack: number[] = [];
    const initialErr = this.#stepScalarOrOpen(startDepth, stack);
    if (initialErr !== undefined) return initialErr;

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const next = this.peek();
      if (next === -1) return malformedJson("Unexpected end of JSON container");
      const isArray = top < 2;
      if (next === (isArray ? 0x5d : 0x7d)) {
        this.#pos++;
        stack.pop();
        continue;
      }
      if (top === 1 || top === 3) {
        if (next !== 0x2c)
          return malformedJson(
            isArray ? "Expected ',' or ']'" : "Expected ',' or '}'",
          );
        this.#pos++;
        this.skipWhitespace();
      } else {
        stack[stack.length - 1] = isArray ? 1 : 3;
      }
      if (!isArray) {
        const k = this.#scanStringToken(0, undefined, false);
        if (!k.ok) return k.error;
        const cErr = this.expectColon();
        if (cErr !== undefined) return cErr;
      }
      const valErr = this.#stepScalarOrOpen(startDepth + stack.length, stack);
      if (valErr !== undefined) return valErr;
    }
    return undefined;
  }

  readObjectEntries(
    depth: number,
    readEntry: () => DotnetDepsParseError | undefined,
  ): DotnetDepsParseError | undefined {
    const depthErr = this.#checkDepth(depth);
    if (depthErr !== undefined) return depthErr;
    if (this.peek() !== 0x7b) return malformedJson("Expected '{'");
    this.#pos++;
    if (this.peek() === 0x7d) {
      this.#pos++;
      return undefined;
    }
    while (true) {
      this.skipWhitespace();
      const entryErr = readEntry();
      if (entryErr !== undefined) return entryErr;
      const sep = this.peek();
      if (sep === 0x7d) {
        this.#pos++;
        return undefined;
      }
      if (sep !== 0x2c) return malformedJson("Expected ',' or '}' in object");
      this.#pos++;
    }
  }

  expectColon(): DotnetDepsParseError | undefined {
    if (this.peek() !== 0x3a) return malformedJson("Expected ':'");
    this.#pos++;
    return undefined;
  }
}

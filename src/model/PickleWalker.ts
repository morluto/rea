import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../domain/parseFailure.js";
import { Budget } from "../domain/budget.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { decodeStrictUtf8, isStrictUtf8 } from "../domain/strictUtf8.js";
import { byteToHex } from "../kernel/byteToHex.js";
import { MODEL_FORMAT, ModelReportBudget } from "./ModelFormat.js";

/**
 * A static model of the values a pickle stream would build. Nothing here is
 * imported, called or constructed: a `call` records that loading the stream
 * would call its callable with these arguments.
 */
export type PickleNode =
  | { readonly kind: "none" | "float" | "buffer" }
  | { readonly kind: "bool"; readonly value: boolean }
  /** `null` when the encoded integer is too long to retain exactly. */
  | { readonly kind: "int"; readonly value: bigint | null }
  | {
      readonly kind: "str";
      /** Display text; Python surrogate code points may pair into one astral character here. */
      readonly value: string;
      /** Exact Python key identity when display text alone loses string provenance. */
      readonly identity?: string;
    }
  | { readonly kind: "bytes"; readonly length: number }
  | { readonly kind: "tuple"; readonly items: PickleNode[] }
  | { readonly kind: "list" | "set"; readonly items: PickleNode[] }
  | { readonly kind: "dict"; readonly entries: [PickleNode, PickleNode][] }
  | { readonly kind: "global"; readonly name: string }
  | { readonly kind: "extension"; readonly code: number }
  | { readonly kind: "persistent"; readonly pid: PickleNode }
  | PickleCall;

export const exactInt = (node: PickleNode | undefined): bigint | undefined =>
  node?.kind === "int" && node.value !== null ? node.value : undefined;

/** A REDUCE/NEWOBJ/OBJ/INST result; APPEND, SETITEM and BUILD record what loading would do to it. */
export interface PickleCall {
  readonly kind: "call";
  readonly callable: PickleNode;
  readonly args: PickleNode;
  /** A statically recognized OrderedDict constructor; entries include its initial pairs. */
  readonly mapping: boolean;
  readonly offset: number;
  readonly items: PickleNode[];
  readonly entries: [PickleNode, PickleNode][];
  readonly states: PickleNode[];
}

interface OrderedDictState {
  checked: number;
  built: number;
  invalid: boolean;
  readonly mapping: {
    readonly kind: "dict";
    readonly entries: [PickleNode, PickleNode][];
  };
}

export interface PickleReference {
  readonly offset: number;
  readonly opcode: string;
  readonly name: string | null;
  /** The copyreg extension code that states the callable instead of a name. */
  readonly extensionCode: number | null;
}

export interface PickleBudgets {
  readonly max_pickle_opcodes: number;
  readonly max_pickle_memo_entries: number;
}

/** Where a stream lives: a file offset, or an offset inside a named archive record. */
export interface PickleStreamSite {
  readonly fileOffset: number | null;
  readonly member: string | null;
}

/** Shared opcode and memo allowances across every stream of one inspection. */
export class PickleWork {
  readonly opcodes: Budget;
  readonly memo: Budget;
  constructor(
    readonly budgets: PickleBudgets,
    readonly reportBudget = new ModelReportBudget(),
  ) {
    this.opcodes = new Budget(budgets.max_pickle_opcodes);
    this.memo = new Budget(budgets.max_pickle_memo_entries);
  }
}

const OPCODES: Readonly<Record<number, string>> = {
  0x28: "MARK",
  0x2e: "STOP",
  0x30: "POP",
  0x31: "POP_MARK",
  0x32: "DUP",
  0x46: "FLOAT",
  0x49: "INT",
  0x4a: "BININT",
  0x4b: "BININT1",
  0x4c: "LONG",
  0x4d: "BININT2",
  0x4e: "NONE",
  0x50: "PERSID",
  0x51: "BINPERSID",
  0x52: "REDUCE",
  0x53: "STRING",
  0x54: "BINSTRING",
  0x55: "SHORT_BINSTRING",
  0x56: "UNICODE",
  0x58: "BINUNICODE",
  0x61: "APPEND",
  0x62: "BUILD",
  0x63: "GLOBAL",
  0x64: "DICT",
  0x7d: "EMPTY_DICT",
  0x65: "APPENDS",
  0x67: "GET",
  0x68: "BINGET",
  0x69: "INST",
  0x6a: "LONG_BINGET",
  0x6c: "LIST",
  0x5d: "EMPTY_LIST",
  0x6f: "OBJ",
  0x70: "PUT",
  0x71: "BINPUT",
  0x72: "LONG_BINPUT",
  0x73: "SETITEM",
  0x74: "TUPLE",
  0x29: "EMPTY_TUPLE",
  0x75: "SETITEMS",
  0x47: "BINFLOAT",
  0x80: "PROTO",
  0x81: "NEWOBJ",
  0x82: "EXT1",
  0x83: "EXT2",
  0x84: "EXT4",
  0x85: "TUPLE1",
  0x86: "TUPLE2",
  0x87: "TUPLE3",
  0x88: "NEWTRUE",
  0x89: "NEWFALSE",
  0x8a: "LONG1",
  0x8b: "LONG4",
  0x42: "BINBYTES",
  0x43: "SHORT_BINBYTES",
  0x8c: "SHORT_BINUNICODE",
  0x8d: "BINUNICODE8",
  0x8e: "BINBYTES8",
  0x8f: "EMPTY_SET",
  0x90: "ADDITEMS",
  0x91: "FROZENSET",
  0x92: "NEWOBJ_EX",
  0x93: "STACK_GLOBAL",
  0x94: "MEMOIZE",
  0x95: "FRAME",
  0x96: "BYTEARRAY8",
  0x97: "NEXT_BUFFER",
  0x98: "READONLY_BUFFER",
};

/** Integers longer than this are retained as unknown values rather than decoded. */
const EXACT_LONG_BYTES = 64;
/** Decimal digits of the largest exact binary long, 2^(8 * EXACT_LONG_BYTES). */
const EXACT_DECIMAL_DIGITS =
  Math.ceil(EXACT_LONG_BYTES * 8 * Math.log10(2)) + 1;
const NONE: PickleNode = { kind: "none" };
const FLOAT: PickleNode = { kind: "float" };

/**
 * A protocol 0 FLOAT operand, checked in one pass: an optional sign, digits
 * with at most one dot (or a leading dot with digits), an optional exponent,
 * or the inf/nan spellings CPython emits. No backtracking, so a long digit
 * run is rejected in linear time.
 */
const isDecimalFloat = (text: string): boolean => {
  const lower = text.toLowerCase();
  const unsigned =
    lower.startsWith("+") || lower.startsWith("-") ? lower.slice(1) : lower;
  if (unsigned === "inf" || unsigned === "infinity" || unsigned === "nan")
    return true;
  let index = 0;
  let digits = 0;
  let dot = false;
  while (index < unsigned.length) {
    const char = unsigned[index]!;
    if (char >= "0" && char <= "9") {
      digits++;
      index++;
    } else if (char === "." && !dot) {
      dot = true;
      index++;
    } else break;
  }
  if (digits === 0) return false;
  if (index === unsigned.length) return true;
  if (unsigned[index] !== "e" && unsigned[index] !== "E") return false;
  index++;
  if (unsigned[index] === "+" || unsigned[index] === "-") index++;
  let exponentDigits = 0;
  while (index < unsigned.length) {
    const char = unsigned[index]!;
    if (char < "0" || char > "9") return false;
    exponentDigits++;
    index++;
  }
  return exponentDigits > 0;
};

/** Signals that the opcode at the current position needs bytes not yet supplied. */
const NEED_MORE = Symbol("need-more-pickle-bytes");

/**
 * Walks one pickle stream (protocols 0–5) opcode by opcode without importing
 * or calling anything. Feed it the stream's bytes from its start; it resumes
 * at the last complete opcode when more bytes arrive.
 */
export class PickleWalker {
  position = 0;
  protocol: number | null = null;
  result: PickleNode | undefined;
  persistentIds = 0;
  trailingValues = 0;
  /** Persistent-ID values in stream order; their meaning belongs to the reader. */
  readonly persistent: PickleNode[] = [];
  readonly opcodes = new Map<number, number>();
  readonly references: PickleReference[] = [];
  #opcodeCount = 0;
  #stack: PickleNode[] = [];
  readonly #marks: number[] = [];
  readonly #memo = new Map<number, PickleNode>();
  /** Entry positions by key identity, for keys whose equality the stream states exactly. */
  readonly #entryKeys = new WeakMap<object, Map<string, number>>();
  readonly #orderedPairs = new WeakMap<PickleNode, OrderedDictState>();
  readonly #pairOwners = new WeakMap<PickleNode, Set<OrderedDictState>>();
  #buffer: Buffer = Buffer.alloc(0);
  #reader = new BinaryReader(this.#buffer, true, MODEL_FORMAT);
  #end = 0;
  #final = false;
  #opcodeStart = 0;

  constructor(
    readonly site: PickleStreamSite,
    readonly work: PickleWork,
  ) {}

  get opcodeCount(): number {
    return this.#opcodeCount;
  }

  get done(): boolean {
    return this.result !== undefined;
  }

  /**
   * Walk as far as `bytes` allow. `final` states that no later bytes exist,
   * so an incomplete opcode is a truncated stream.
   * Returns true once STOP completed the stream.
   */
  feed(bytes: Buffer, final: boolean): boolean {
    this.#buffer = bytes;
    this.#reader = new BinaryReader(bytes, true, MODEL_FORMAT);
    this.#end = bytes.length;
    this.#final = final;
    while (this.result === undefined) {
      this.#opcodeStart = this.position;
      try {
        this.#step();
      } catch (cause) {
        if (cause !== NEED_MORE) throw cause;
        this.position = this.#opcodeStart;
        if (!final) return false;
        throw this.#truncated();
      }
    }
    return true;
  }

  #at(offset: number): number {
    return (this.site.fileOffset ?? 0) + offset;
  }

  #where(offset = this.#opcodeStart) {
    return {
      offset: this.#at(offset),
      ...(this.site.member === null ? {} : { field: this.site.member }),
    };
  }

  #describe(offset = this.#opcodeStart): string {
    return this.site.member === null
      ? `at file offset ${String(this.#at(offset))}`
      : `at offset ${String(offset)} of ${this.site.member}`;
  }

  #truncated(): ParseFailureError<"truncated"> {
    const name = OPCODES[this.#buffer[this.#opcodeStart] ?? -1];
    return truncatedInput(
      MODEL_FORMAT,
      this.#opcodeStart >= this.#end
        ? `Pickle stream ends before STOP ${this.#describe()}`
        : `Pickle ${name ?? "opcode"} ${this.#describe()} is truncated`,
      this.#where(),
    );
  }

  malformed(
    detail: string,
    offset = this.#opcodeStart,
  ): ParseFailureError<"malformed"> {
    return malformedInput(
      MODEL_FORMAT,
      `${detail} ${this.#describe(offset)}`,
      this.#where(offset),
    );
  }

  #need(length: number): number {
    if (this.position + length > this.#end) throw NEED_MORE;
    const start = this.position;
    this.position += length;
    return start;
  }

  #bytes(length: number): Buffer {
    const start = this.#need(length);
    return this.#buffer.subarray(start, start + length);
  }

  #u8(): number {
    return this.#buffer[this.#need(1)]!;
  }

  #u16(): number {
    return this.#reader.u16(this.#need(2));
  }

  #u32(): number {
    return this.#reader.u32(this.#need(4));
  }

  #length64(): number {
    const value = this.#reader.word(this.#need(8), 64);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw this.malformed("Pickle length exceeds exact host precision");
    return Number(value);
  }

  /** A protocol 0 argument line, without its newline. */
  #line(): Buffer {
    const newline = this.#buffer.indexOf(0x0a, this.position);
    if (newline < 0 || newline >= this.#end) throw NEED_MORE;
    const line = this.#buffer.subarray(this.position, newline);
    this.position = newline + 1;
    return line;
  }

  #utf8(bytes: Buffer, what: string): string {
    try {
      return decodeStrictUtf8(bytes, "preserve");
    } catch {
      throw this.malformed(`Pickle ${what} is not valid UTF-8`);
    }
  }

  /** BINUNICODE strings: UTF-8 with Python's surrogatepass, so lone surrogates are valid. */
  #unicode(bytes: Buffer, what: string): PickleNode {
    if (isStrictUtf8(bytes))
      return { kind: "str", value: decodeStrictUtf8(bytes, "preserve") };
    const decoded = decodeSurrogatePass(bytes);
    if (decoded === undefined)
      throw this.malformed(`Pickle ${what} is not valid UTF-8`);
    return { kind: "str", ...decoded };
  }

  #legacyString(value: string): PickleNode {
    // Python 2's default ASCII coercion does not equate non-ASCII bytes with Unicode.
    return /[^\x00-\x7f]/u.test(value)
      ? { kind: "str", value, identity: `b${value}` }
      : { kind: "str", value };
  }

  /** Protocol 0 UNICODE: raw-unicode-escape, where only an odd backslash run before u or U escapes. */
  #rawUnicode(line: Buffer): PickleNode {
    const text = line.toString("latin1");
    let surrogates = false;
    const value = this.#rawUnicodeText(
      text,
      (slice) => slice,
      (point) => {
        if (point >= 0xd800 && point <= 0xdfff) surrogates = true;
        return String.fromCodePoint(point);
      },
      "",
    );
    // Surrogate code points stay distinct in the identity, so equal-looking keys are not merged.
    return surrogates
      ? {
          kind: "str",
          value,
          identity: this.#rawUnicodeText(
            text,
            identityText,
            identityPoint,
            "p",
          ),
        }
      : { kind: "str", value };
  }

  /**
   * One pass over raw-unicode-escape text: each backslash run is measured once,
   * only an odd run before u or U escapes, and output joins in bounded chunks.
   */
  #rawUnicodeText(
    text: string,
    literal: (slice: string) => string,
    decoded: (point: number) => string,
    prefix: string,
  ): string {
    const out = new ChunkedText();
    out.push(prefix);
    let index = 0;
    for (let slash = text.indexOf("\\"); slash >= 0;) {
      let end = slash;
      while (text.charCodeAt(end) === 0x5c) end++;
      const marker = text[end];
      if ((end - slash) % 2 === 0 || (marker !== "u" && marker !== "U")) {
        slash = text.indexOf("\\", end);
        continue;
      }
      const digits = marker === "u" ? 4 : 8;
      const hex = text.slice(end + 1, end + 1 + digits);
      if (hex.length !== digits || !/^[0-9a-fA-F]*$/u.test(hex))
        throw this.malformed(
          `Pickle UNICODE has a truncated \\${marker} escape`,
        );
      const point = parseInt(hex, 16);
      if (point > 0x10ffff)
        throw this.malformed(
          `Pickle UNICODE escape \\U${hex} is beyond U+10FFFF`,
        );
      // The escaping backslash is dropped; the even run before it stays literal.
      out.push(literal(text.slice(index, end - 1)));
      out.push(decoded(point));
      index = end + 1 + digits;
      slash = text.indexOf("\\", index);
    }
    out.push(literal(text.slice(index)));
    return out.join();
  }

  /**
   * A protocol 0 decimal argument. Digits past the exact binary-long bound are
   * validated but not converted, so one opcode cannot force an unbounded BigInt.
   */
  #decimal(line: string, what: string): bigint | null {
    const text = line.trim();
    if (!/^[+-]?[0-9]+$/u.test(text))
      throw this.malformed(`Pickle ${what} argument is not a decimal integer`);
    const digits = text.length - (/^[+-]/u.test(text) ? 1 : 0);
    return digits > EXACT_DECIMAL_DIGITS ? null : BigInt(text);
  }

  /** A protocol 0 GET or PUT memo key, which must be exact. */
  #decimalKey(what: string): bigint {
    const key = this.#decimal(this.#line().toString("latin1"), what);
    if (key === null)
      throw this.malformed(`Pickle ${what} memo key exceeds exact precision`);
    return key;
  }

  #push(node: PickleNode): void {
    this.#stack.push(node);
  }

  #pop(): PickleNode {
    if (this.#stack.length <= (this.#marks.at(-1) ?? 0))
      throw this.malformed("Pickle opcode pops from an empty stack");
    return this.#stack.pop()!;
  }

  #top(): PickleNode {
    if (this.#stack.length <= (this.#marks.at(-1) ?? 0))
      throw this.malformed("Pickle opcode reads an empty stack");
    return this.#stack.at(-1)!;
  }

  #popMark(): PickleNode[] {
    const mark = this.#marks.pop();
    if (mark === undefined)
      throw this.malformed("Pickle opcode requires a MARK that is not open");
    return this.#stack.splice(mark);
  }

  #memoPut(key: number, node: PickleNode): void {
    if (!this.#memo.has(key)) {
      this.work.memo.charge(1, () =>
        decodeLimit(
          MODEL_FORMAT,
          `Pickle memo entries exceed max_pickle_memo_entries (${String(this.work.budgets.max_pickle_memo_entries)}) ${this.#describe()}`,
          {
            name: "max_pickle_memo_entries",
            maximum: this.work.budgets.max_pickle_memo_entries,
          },
          this.#where(),
        ),
      );
    }
    this.#memo.set(key, node);
  }

  #memoGet(key: bigint | number): PickleNode {
    const node =
      typeof key === "number" || (key >= 0n && key <= 0xffffffffn)
        ? this.#memo.get(Number(key))
        : undefined;
    if (node === undefined)
      throw this.malformed(
        `Pickle memo misuse: GET of undefined memo key ${String(key)}`,
      );
    return node;
  }

  #putKey(key: bigint): number {
    if (key < 0n || key > 0xffffffffn)
      throw this.malformed(
        `Pickle memo misuse: PUT key ${String(key)} is out of range`,
      );
    return Number(key);
  }

  /** Record an import or call by how the stream states its callable, if it does. */
  #reference(opcode: string, callable: PickleNode | undefined): void {
    this.references.push({
      offset: this.#at(this.#opcodeStart),
      opcode,
      name: callable === undefined ? null : calleeName(callable),
      extensionCode: callable?.kind === "extension" ? callable.code : null,
    });
  }

  #global(opcode: string, module: string, name: string): PickleNode {
    const node: PickleNode = { kind: "global", name: `${module}.${name}` };
    this.#reference(opcode, node);
    return node;
  }

  #call(opcode: string, callable: PickleNode, args: PickleNode): PickleCall {
    this.#reference(opcode, callable);
    const orderedDict = calleeName(callable) === "collections.OrderedDict";
    const pairs =
      orderedDict &&
      opcode === "REDUCE" &&
      args.kind === "tuple" &&
      args.items.length === 1
        ? this.#constructorEntries(args.items[0]!)
        : undefined;
    const mapping =
      orderedDict &&
      args.kind === "tuple" &&
      (args.items.length === 0 || pairs !== undefined);
    const call: PickleCall = {
      kind: "call",
      callable,
      args,
      mapping,
      offset: this.#at(this.#opcodeStart),
      items: [],
      entries: [],
      states: [],
    };
    // Capture constructor entries now, before later opcodes can mutate the argument lists.
    if (pairs !== undefined) {
      for (const pair of pairs) {
        this.#entries(call, pair, opcode, true);
      }
    }
    return call;
  }

  #constructorEntries(
    node: PickleNode,
  ): [PickleNode, PickleNode][] | undefined {
    if (node.kind !== "list") return undefined;
    let state = this.#orderedPairs.get(node);
    if (state === undefined) {
      this.work.reportBudget.charge(64);
      state = {
        checked: 0,
        built: 0,
        invalid: false,
        mapping: { kind: "dict", entries: [] },
      };
      this.#orderedPairs.set(node, state);
    }
    if (state.invalid) return undefined;
    while (state.checked < node.items.length) {
      const pair = node.items[state.checked]!;
      if (
        (pair.kind !== "list" && pair.kind !== "tuple") ||
        pair.items.length !== 2 ||
        (pair.items[0]?.kind !== "str" && exactInt(pair.items[0]) === undefined)
      ) {
        return undefined;
      }
      if (pair.kind === "list") {
        let owners = this.#pairOwners.get(pair);
        if (owners === undefined) {
          owners = new Set();
          this.#pairOwners.set(pair, owners);
        }
        if (!owners.has(state)) {
          this.work.reportBudget.charge(64);
          owners.add(state);
        }
      }
      state.checked++;
    }
    // Previously checked mutable pairs invalidate their owners in #items.
    const pairs = node.items as (PickleNode & {
      readonly items: PickleNode[];
    })[];
    while (state.built < pairs.length) {
      this.#entries(state.mapping, pairs[state.built]!.items, "REDUCE", true);
      state.built++;
    }
    return state.mapping.entries;
  }

  #items(target: PickleNode, items: PickleNode[], opcode: string): void {
    // A loop, not a spread: one APPENDS may carry more values than a call accepts.
    if (target.kind === "list" || target.kind === "call") {
      for (const item of items) target.items.push(item);
      if (items.length > 0) {
        for (const state of this.#pairOwners.get(target) ?? [])
          state.invalid = true;
        this.#pairOwners.delete(target);
      }
    } else
      throw this.malformed(`Pickle ${opcode} target is not a list or object`);
  }

  #entries(
    target: PickleNode,
    items: PickleNode[],
    opcode: string,
    chargeNew = false,
  ): void {
    if (items.length % 2 !== 0)
      throw this.malformed(`Pickle ${opcode} has an unpaired key`);
    if (target.kind !== "dict" && target.kind !== "call")
      throw this.malformed(`Pickle ${opcode} target is not a dict or object`);
    // SETITEM replaces an equal key, so the model keeps only the value loading would leave.
    let keys = this.#entryKeys.get(target);
    if (keys === undefined) {
      keys = new Map();
      this.#entryKeys.set(target, keys);
    }
    for (let index = 0; index < items.length; index += 2) {
      const entry: [PickleNode, PickleNode] = [
        items[index]!,
        items[index + 1]!,
      ];
      const identity = entryIdentity(entry[0]);
      const existing = identity === undefined ? undefined : keys.get(identity);
      // Python keeps the first equal key and replaces only its value.
      if (existing !== undefined)
        target.entries[existing] = [target.entries[existing]![0], entry[1]];
      else {
        if (chargeNew) this.work.reportBudget.charge(128);
        if (identity !== undefined) keys.set(identity, target.entries.length);
        target.entries.push(entry);
      }
    }
  }

  #long(bytes: Buffer): PickleNode {
    if (bytes.length === 0) return { kind: "int", value: 0n };
    if (bytes.length > EXACT_LONG_BYTES) return { kind: "int", value: null };
    let value = 0n;
    for (let index = bytes.length - 1; index >= 0; index--)
      value = (value << 8n) | BigInt(bytes[index]!);
    if ((bytes.at(-1)! & 0x80) !== 0) value -= 1n << BigInt(bytes.length * 8);
    return { kind: "int", value };
  }

  #step(): void {
    const code = this.#u8();
    const name = OPCODES[code];
    if (name === undefined)
      throw this.malformed(`Unknown pickle opcode 0x${byteToHex(code)}`);
    // Operands are read before any state changes, so a resumed opcode replays cleanly.
    switch (code) {
      case 0x80: {
        const protocol = this.#u8();
        if (protocol > 5)
          throw unsupportedInput(
            MODEL_FORMAT,
            `Pickle protocol ${String(protocol)} ${this.#describe()} is newer than protocol 5`,
            this.#where(),
          );
        this.#count(code);
        this.protocol ??= protocol;
        return;
      }
      case 0x95: {
        // An unpickler reads a whole frame before its opcodes; a short frame is truncated here.
        const length = this.#length64();
        if (this.position + length > this.#end) throw NEED_MORE;
        this.#count(code);
        return;
      }
      case 0x2e:
        this.#count(code);
        this.#stop();
        return;
      default:
        break;
    }
    const apply = this.#operation(code, name);
    this.#count(code);
    apply();
  }

  #count(code: number): void {
    this.work.opcodes.charge(1, () =>
      decodeLimit(
        MODEL_FORMAT,
        `Pickle opcodes exceed max_pickle_opcodes (${String(this.work.budgets.max_pickle_opcodes)}) ${this.#describe()}`,
        {
          name: "max_pickle_opcodes",
          maximum: this.work.budgets.max_pickle_opcodes,
        },
        this.#where(),
      ),
    );
    this.#opcodeCount++;
    this.opcodes.set(code, (this.opcodes.get(code) ?? 0) + 1);
  }

  #stop(): void {
    const value = this.#pop();
    if (this.#marks.length > 0)
      throw this.malformed("Pickle STOP leaves a MARK open");
    this.trailingValues = this.#stack.length;
    this.#stack = [];
    this.result = value;
  }

  /** Read the operands of one opcode and return its effect on the stack and memo. */
  #operation(code: number, name: string): () => void {
    const push = (node: PickleNode) => () => this.#push(node);
    switch (code) {
      case 0x28:
        return () => this.#marks.push(this.#stack.length);
      case 0x30:
        return () => {
          if (this.#stack.length > (this.#marks.at(-1) ?? 0)) this.#pop();
          else this.#popMark();
        };
      case 0x31:
        return () => void this.#popMark();
      case 0x32:
        return () => this.#push(this.#top());
      case 0x46: {
        const text = this.#line().toString("latin1").trim();
        if (!isDecimalFloat(text))
          throw this.malformed("Pickle FLOAT argument is not a decimal float");
        return push(FLOAT);
      }
      case 0x47:
        this.#bytes(8);
        return push(FLOAT);
      case 0x49: {
        const text = this.#line().toString("latin1");
        if (text === "00") return push({ kind: "bool", value: false });
        if (text === "01") return push({ kind: "bool", value: true });
        return push({ kind: "int", value: this.#decimal(text, "INT") });
      }
      case 0x4c: {
        const text = this.#line().toString("latin1").replace(/L$/u, "");
        return push({ kind: "int", value: this.#decimal(text, "LONG") });
      }
      case 0x4a:
        return push({
          kind: "int",
          value: BigInt(this.#reader.i32(this.#need(4))),
        });
      case 0x4b:
        return push({ kind: "int", value: BigInt(this.#u8()) });
      case 0x4d:
        return push({ kind: "int", value: BigInt(this.#u16()) });
      case 0x8a:
        return push(this.#long(this.#bytes(this.#u8())));
      case 0x8b: {
        const length = this.#reader.i32(this.#need(4));
        if (length < 0) throw this.malformed("Pickle LONG4 length is negative");
        return push(this.#long(this.#bytes(length)));
      }
      case 0x4e:
        return push(NONE);
      case 0x88:
        return push({ kind: "bool", value: true });
      case 0x89:
        return push({ kind: "bool", value: false });
      case 0x53:
        return push(this.#legacyString(this.#quoted(this.#line())));
      case 0x54: {
        const length = this.#reader.i32(this.#need(4));
        if (length < 0)
          throw this.malformed("Pickle BINSTRING length is negative");
        return push(this.#legacyString(this.#bytes(length).toString("latin1")));
      }
      case 0x55:
        return push(
          this.#legacyString(this.#bytes(this.#u8()).toString("latin1")),
        );
      case 0x56:
        return push(this.#rawUnicode(this.#line()));
      case 0x58:
        return push(this.#unicode(this.#bytes(this.#u32()), "BINUNICODE"));
      case 0x8c:
        return push(this.#unicode(this.#bytes(this.#u8()), "SHORT_BINUNICODE"));
      case 0x8d:
        return push(
          this.#unicode(this.#bytes(this.#length64()), "BINUNICODE8"),
        );
      case 0x42:
        return push({ kind: "bytes", length: this.#bytes(this.#u32()).length });
      case 0x43:
        return push({ kind: "bytes", length: this.#bytes(this.#u8()).length });
      case 0x8e:
      case 0x96:
        return push({
          kind: "bytes",
          length: this.#bytes(this.#length64()).length,
        });
      case 0x97:
        return push({ kind: "buffer" });
      case 0x98:
        return () => void this.#top();
      case 0x29:
        return push({ kind: "tuple", items: [] });
      case 0x5d:
        return push({ kind: "list", items: [] });
      case 0x7d:
        return push({ kind: "dict", entries: [] });
      case 0x8f:
        return push({ kind: "set", items: [] });
      case 0x74:
        return () => this.#push({ kind: "tuple", items: this.#popMark() });
      case 0x6c:
        return () => this.#push({ kind: "list", items: this.#popMark() });
      case 0x91:
        return () => this.#push({ kind: "set", items: this.#popMark() });
      case 0x85:
      case 0x86:
      case 0x87:
        return () => {
          const items: PickleNode[] = [];
          for (let count = code - 0x84; count > 0; count--)
            items.unshift(this.#pop());
          this.#push({ kind: "tuple", items });
        };
      case 0x64:
        return () => {
          const dict: PickleNode = { kind: "dict", entries: [] };
          this.#entries(dict, this.#popMark(), name);
          this.#push(dict);
        };
      case 0x61:
        return () => {
          const value = this.#pop();
          this.#items(this.#top(), [value], name);
        };
      case 0x65:
        return () => {
          const items = this.#popMark();
          this.#items(this.#top(), items, name);
        };
      case 0x90:
        return () => {
          const items = this.#popMark();
          const target = this.#top();
          if (target.kind !== "set" && target.kind !== "call")
            throw this.malformed("Pickle ADDITEMS target is not a set");
          for (const item of items) target.items.push(item);
        };
      case 0x73:
        return () => {
          const value = this.#pop();
          const key = this.#pop();
          this.#entries(this.#top(), [key, value], name);
        };
      case 0x75:
        return () => {
          const items = this.#popMark();
          this.#entries(this.#top(), items, name);
        };
      case 0x67: {
        const key = this.#decimalKey("GET");
        return () => this.#push(this.#memoGet(key));
      }
      case 0x68: {
        const key = this.#u8();
        return () => this.#push(this.#memoGet(key));
      }
      case 0x6a: {
        const key = this.#u32();
        return () => this.#push(this.#memoGet(key));
      }
      case 0x70: {
        const key = this.#putKey(this.#decimalKey("PUT"));
        return () => this.#memoPut(key, this.#top());
      }
      case 0x71: {
        const key = this.#u8();
        return () => this.#memoPut(key, this.#top());
      }
      case 0x72: {
        const key = this.#u32();
        return () => this.#memoPut(key, this.#top());
      }
      case 0x94:
        return () => this.#memoPut(this.#memo.size, this.#top());
      case 0x63: {
        const module = this.#utf8(this.#line(), "GLOBAL module");
        const qualified = this.#utf8(this.#line(), "GLOBAL name");
        return () => this.#push(this.#global(name, module, qualified));
      }
      case 0x93:
        return () => {
          const qualified = this.#pop();
          const module = this.#pop();
          if (module.kind !== "str" || qualified.kind !== "str")
            throw this.malformed(
              "Pickle STACK_GLOBAL module and name are not strings",
            );
          this.#push(this.#global(name, module.value, qualified.value));
        };
      case 0x82:
      case 0x83:
      case 0x84: {
        // Unpicklers read EXT4 as a signed integer and refuse a code <= 0.
        const extension =
          code === 0x82
            ? this.#u8()
            : code === 0x83
              ? this.#u16()
              : this.#u32() | 0;
        if (extension <= 0)
          throw this.malformed(
            `Pickle ${name} specifies extension code ${String(extension)}, but unpicklers refuse a code <= 0`,
          );
        return () => {
          const node: PickleNode = { kind: "extension", code: extension };
          this.#reference(name, node);
          this.#push(node);
        };
      }
      case 0x50: {
        const pid = this.#line().toString("latin1");
        return () => {
          this.persistentIds++;
          const node: PickleNode = {
            kind: "persistent",
            pid: { kind: "str", value: pid },
          };
          this.persistent.push(node);
          this.#push(node);
        };
      }
      case 0x51:
        return () => {
          const node: PickleNode = { kind: "persistent", pid: this.#pop() };
          this.persistentIds++;
          this.persistent.push(node);
          this.#push(node);
        };
      case 0x52:
        return () => {
          const args = this.#pop();
          const callable = this.#pop();
          this.#push(this.#call(name, callable, args));
        };
      case 0x81:
        return () => {
          const args = this.#pop();
          const cls = this.#pop();
          this.#push(this.#call(name, cls, args));
        };
      case 0x92:
        return () => {
          const kwargs = this.#pop();
          const args = this.#pop();
          const cls = this.#pop();
          this.#push(
            this.#call(name, cls, { kind: "tuple", items: [args, kwargs] }),
          );
        };
      case 0x6f:
        return () => {
          const items = this.#popMark();
          const cls = items.shift();
          if (cls === undefined)
            throw this.malformed("Pickle OBJ has no class after its MARK");
          this.#push(this.#call(name, cls, { kind: "tuple", items }));
        };
      case 0x69: {
        const module = this.#utf8(this.#line(), "INST module");
        const qualified = this.#utf8(this.#line(), "INST name");
        return () => {
          const items = this.#popMark();
          const cls = this.#global(name, module, qualified);
          // INST both imports and calls; the import is the reference above.
          this.#push({
            kind: "call",
            callable: cls,
            args: { kind: "tuple", items },
            mapping:
              calleeName(cls) === "collections.OrderedDict" &&
              items.length === 0,
            offset: this.#at(this.#opcodeStart),
            items: [],
            entries: [],
            states: [],
          });
        };
      }
      case 0x62:
        return () => {
          const state = this.#pop();
          const target = this.#top();
          this.#reference(
            name,
            target.kind === "call" ? target.callable : undefined,
          );
          if (target.kind === "call") target.states.push(state);
        };
      default:
        throw this.malformed(`Pickle opcode ${name} is not handled`);
    }
  }

  /** Protocol 0 STRING: a quoted Python 2 repr. */
  #quoted(line: Buffer): string {
    const text = line.toString("latin1");
    const quote = text[0];
    if (
      text.length < 2 ||
      (quote !== "'" && quote !== '"') ||
      text.at(-1) !== quote
    )
      throw this.malformed("Pickle STRING argument is not quoted");
    // Python's string-escape rules; an unknown escape keeps its backslash.
    return text
      .slice(1, -1)
      .replace(
        /\\(x[0-9a-fA-F]{2}|[0-7]{1,3}|[\s\S]|$)/gu,
        (_match, escape: string) => {
          if (escape === "" || escape === "x")
            throw this.malformed(
              escape === ""
                ? "Pickle STRING argument ends with a lone backslash"
                : "Pickle STRING argument has a truncated \\x escape",
            );
          if (escape.length === 3 && escape[0] === "x")
            return String.fromCharCode(parseInt(escape.slice(1), 16));
          if (/^[0-7]/u.test(escape))
            return String.fromCharCode(parseInt(escape, 8) & 0xff);
          return PYTHON_STRING_ESCAPES[escape] ?? `\\${escape}`;
        },
      );
  }
}

const PYTHON_STRING_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "",
  "\\": "\\",
  "'": "'",
  '"': '"',
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

const entryIdentities = new WeakMap<PickleNode, string>();

/**
 * Python treats equal str, int and bool keys as one dict key; other keys stay
 * distinct. A key node's identity is built once, so a memoized key reused in
 * many writes is hashed once rather than rebuilt per write.
 */
const entryIdentity = (key: PickleNode): string | undefined => {
  switch (key.kind) {
    case "str": {
      let identity = entryIdentities.get(key);
      if (identity === undefined) {
        identity = key.identity ?? `s${key.value}`;
        entryIdentities.set(key, identity);
      }
      return identity;
    }
    case "int":
      return key.value === null ? undefined : `i${key.value.toString()}`;
    case "bool":
      return key.value ? "i1" : "i0";
    case "none":
      return "n";
    default:
      return undefined;
  }
};

/** Joins text slices in bounded batches, so a long string never holds one array slot per slice. */
class ChunkedText {
  readonly #chunks: string[] = [];
  readonly #batch: string[] = [];

  push(text: string): void {
    if (text.length === 0) return;
    this.#batch.push(text);
    if (this.#batch.length >= 4096) this.#flush();
  }

  join(): string {
    this.#flush();
    return this.#chunks.join("");
  }

  #flush(): void {
    if (this.#batch.length === 0) return;
    this.#chunks.push(this.#batch.join(""));
    this.#batch.length = 0;
  }
}

/**
 * Identity text for a str holding Python surrogate code points: backslashes are
 * doubled and each surrogate is `\uXXXX`, so the code point sequence is exact.
 */
const identityText = (text: string): string => text.replaceAll("\\", "\\\\");

const identityPoint = (point: number): string =>
  point >= 0xd800 && point <= 0xdfff
    ? `\\u${point.toString(16).padStart(4, "0")}`
    : identityText(String.fromCodePoint(point));

/**
 * UTF-8 that also admits encoded surrogates (U+D800–U+DFFF), as Python's
 * surrogatepass handler does. Undefined for any other invalid sequence.
 */
const decodeSurrogatePass = (
  bytes: Uint8Array,
): { value: string; identity: string } | undefined => {
  const value = new ChunkedText();
  const identity = new ChunkedText();
  identity.push("p");
  const units: number[] = [];
  const flush = () => {
    const text = String.fromCharCode(...units);
    value.push(text);
    units.length = 0;
  };
  let literal = 0;
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index]!;
    const width =
      lead < 0x80
        ? 1
        : lead >= 0xc2 && lead < 0xe0
          ? 2
          : lead >= 0xe0 && lead < 0xf0
            ? 3
            : lead >= 0xf0 && lead < 0xf5
              ? 4
              : 0;
    if (width === 0 || index + width > bytes.length) return undefined;
    let point = width === 1 ? lead : lead & (0xff >> (width + 1));
    for (let offset = 1; offset < width; offset++) {
      const next = bytes[index + offset]!;
      if ((next & 0xc0) !== 0x80) return undefined;
      point = (point << 6) | (next & 0x3f);
    }
    const minimum = [0, 0, 0x80, 0x800, 0x10000][width]!;
    if (point < minimum || point > 0x10ffff) return undefined;
    if (point >= 0xd800 && point <= 0xdfff) {
      // The identity copies the strict text before this surrogate, then marks the surrogate.
      flush();
      identity.push(
        identityText(
          decodeStrictUtf8(bytes.subarray(literal, index), "preserve"),
        ),
      );
      identity.push(identityPoint(point));
      literal = index + width;
    }
    if (point >= 0x10000) {
      point -= 0x10000;
      units.push(0xd800 + (point >> 10), 0xdc00 + (point & 0x3ff));
    } else units.push(point);
    if (units.length >= 8192) flush();
    index += width;
  }
  flush();
  identity.push(
    identityText(decodeStrictUtf8(bytes.subarray(literal), "preserve")),
  );
  return { value: value.join(), identity: identity.join() };
};

/** The qualified name of a callable when the stream states it. */
export const calleeName = (node: PickleNode): string | null =>
  node.kind === "global" ? node.name : null;

/** Stable opcode name for a byte that the walker counted. */
export const pickleOpcodeName = (code: number): string =>
  OPCODES[code] ?? `0x${code.toString(16)}`;

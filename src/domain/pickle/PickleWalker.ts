import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { Budget } from "../budget.js";
import { BinaryReader } from "../binaryContainer.js";
import { decodeStrictUtf8, isStrictUtf8 } from "../strictUtf8.js";
import { byteToHex } from "../../kernel/byteToHex.js";

export type PickleNode =
  | { readonly kind: "none" | "buffer" }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly value: bigint | null }
  | {
      readonly kind: "str";
      readonly value: string;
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

export interface PickleCall {
  readonly kind: "call";
  readonly callable: PickleNode;
  readonly args: PickleNode;
  readonly mapping: boolean;
  readonly offset: number;
  readonly items: PickleNode[];
  readonly entries: [PickleNode, PickleNode][];
  readonly states: PickleNode[];
}

export type EmbeddedPickleData =
  | { readonly kind: "raw"; readonly length: number; readonly padded: boolean }
  | { readonly kind: "pickle" };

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
  readonly extensionCode: number | null;
}

export interface PickleBudgets {
  readonly max_pickle_opcodes: number;
  readonly max_pickle_memo_entries: number;
}

export interface PickleStreamSite {
  readonly fileOffset: number | null;
  readonly member: string | null;
}

export interface PickleReportBudget {
  charge(bytes: number): void;
}

export class PickleWork {
  readonly opcodes: Budget;
  readonly memo: Budget;
  constructor(
    readonly budgets: PickleBudgets,
    readonly format: string,
    readonly reportBudget: PickleReportBudget,
    readonly heapBudget?: PickleReportBudget,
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

const EXACT_LONG_BYTES = 64;
const EXACT_DECIMAL_DIGITS =
  Math.ceil(EXACT_LONG_BYTES * 8 * Math.log10(2)) + 1;
const NONE: PickleNode = { kind: "none" };

const SLOT_BYTES = 16;
const MEMO_BYTES = 64;
const REFERENCE_BYTES = 128;
const CONTAINER_BYTES = 256;
const ENTRY_BYTES = 256;

const textBytes = (node: PickleNode): number =>
  node.kind === "str"
    ? 2 * (node.value.length + (node.identity?.length ?? 0))
    : 0;

const nodeBytes = (node: PickleNode): number => {
  switch (node.kind) {
    case "str":
      return 96 + textBytes(node);
    case "tuple":
    case "list":
    case "set":
      return CONTAINER_BYTES + SLOT_BYTES * node.items.length;
    case "dict":
      return CONTAINER_BYTES;
    case "call":
      return 2 * CONTAINER_BYTES;
    case "persistent":
      return CONTAINER_BYTES + textBytes(node.pid);
    default:
      return 96;
  }
};

const decimalFloat = (text: string): number | undefined => {
  const lower = text.toLowerCase();
  const unsigned =
    lower.startsWith("+") || lower.startsWith("-") ? lower.slice(1) : lower;
  if (unsigned === "nan") return Number.NaN;
  if (unsigned === "inf" || unsigned === "infinity")
    return lower.startsWith("-")
      ? Number.NEGATIVE_INFINITY
      : Number.POSITIVE_INFINITY;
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
  if (digits === 0) return undefined;
  if (index === unsigned.length) return Number(lower);
  if (unsigned[index] !== "e") return undefined;
  index++;
  if (unsigned[index] === "+" || unsigned[index] === "-") index++;
  let exponentDigits = 0;
  while (index < unsigned.length) {
    const char = unsigned[index]!;
    if (char < "0" || char > "9") return undefined;
    exponentDigits++;
    index++;
  }
  return exponentDigits > 0 ? Number(lower) : undefined;
};

const NEED_MORE = Symbol("need-more-pickle-bytes");

export class PickleWalker {
  position = 0;
  protocol: number | null = null;
  result: PickleNode | undefined;
  persistentIds = 0;
  trailingValues = 0;
  readonly persistent: PickleNode[] = [];
  readonly opcodes = new Map<number, number>();
  readonly references: PickleReference[] = [];
  readonly nested: PickleWalker[] = [];
  readonly rawArrays = { count: 0, bytes: 0, firstOffset: 0 };
  #embedded: EmbeddedPickleData | undefined;
  #nestedWalker: PickleWalker | undefined;
  #opcodeCount = 0;
  #stack: PickleNode[] = [];
  readonly #marks: number[] = [];
  readonly #memo = new Map<number, PickleNode>();
  readonly #entryKeys = new WeakMap<object, Map<string | PickleNode, number>>();
  readonly #orderedPairs = new WeakMap<PickleNode, OrderedDictState>();
  readonly #pairOwners = new WeakMap<PickleNode, Set<OrderedDictState>>();
  #buffer: Buffer = Buffer.alloc(0);
  #reader: BinaryReader;
  #end = 0;
  #final = false;
  #opcodeStart = 0;

  constructor(
    readonly site: PickleStreamSite,
    readonly work: PickleWork,
    readonly embeddedData?: (
      built: PickleCall,
    ) => EmbeddedPickleData | undefined,
  ) {
    this.#reader = new BinaryReader(this.#buffer, true, work.format);
  }

  get opcodeCount(): number {
    return this.#opcodeCount;
  }

  get done(): boolean {
    return this.result !== undefined;
  }

  feed(bytes: Buffer, final: boolean): boolean {
    this.#buffer = bytes;
    this.#reader = new BinaryReader(bytes, true, this.work.format);
    this.#end = bytes.length;
    this.#final = final;
    while (this.result === undefined) {
      this.#opcodeStart = this.position;
      try {
        if (this.#embedded === undefined) this.#step();
        else this.#readEmbedded(this.#embedded);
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

  #truncated(requiredBytes?: number): ParseFailureError<"truncated"> {
    const name = OPCODES[this.#buffer[this.#opcodeStart] ?? -1];
    return truncatedInput(
      this.work.format,
      this.#opcodeStart >= this.#end
        ? `Pickle stream ends before STOP ${this.#describe()}`
        : `Pickle ${name ?? "opcode"} ${this.#describe()} is truncated`,
      {
        ...this.#where(),
        ...(requiredBytes === undefined
          ? {}
          : {
              extent: {
                availableBytes: this.#end - this.#opcodeStart,
                requiredBytes,
              },
            }),
      },
    );
  }

  malformed(
    detail: string,
    offset = this.#opcodeStart,
  ): ParseFailureError<"malformed"> {
    return malformedInput(
      this.work.format,
      `${detail} ${this.#describe(offset)}`,
      this.#where(offset),
    );
  }

  #checkAvailable(length: number): void {
    if (length <= this.#end - this.position) return;
    const requiredBytes = this.position - this.#opcodeStart + length;
    if (
      this.#final &&
      this.#opcodeStart < this.#end &&
      Number.isSafeInteger(requiredBytes)
    )
      throw this.#truncated(requiredBytes);
    throw NEED_MORE;
  }

  #need(length: number): number {
    this.#checkAvailable(length);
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

  #unicode(bytes: Buffer, what: string): PickleNode {
    if (isStrictUtf8(bytes))
      return { kind: "str", value: decodeStrictUtf8(bytes, "preserve") };
    const decoded = decodeSurrogatePass(bytes);
    if (decoded === undefined)
      throw this.malformed(`Pickle ${what} is not valid UTF-8`);
    return { kind: "str", ...decoded };
  }

  #legacyString(value: string): PickleNode {
    return /[^\x00-\x7f]/u.test(value)
      ? { kind: "str", value, identity: `b${value}` }
      : { kind: "str", value };
  }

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
      out.push(literal(text.slice(index, end - 1)));
      out.push(decoded(point));
      index = end + 1 + digits;
      slash = text.indexOf("\\", index);
    }
    out.push(literal(text.slice(index)));
    return out.join();
  }

  #decimal(line: string, what: string): bigint | null {
    const text = line.trim();
    if (!/^[+-]?[0-9]+$/u.test(text))
      throw this.malformed(`Pickle ${what} argument is not a decimal integer`);
    const digits = text.length - (/^[+-]/u.test(text) ? 1 : 0);
    return digits > EXACT_DECIMAL_DIGITS ? null : BigInt(text);
  }

  #decimalKey(what: string): bigint {
    const key = this.#decimal(this.#line().toString("latin1"), what);
    if (key === null)
      throw this.malformed(`Pickle ${what} memo key exceeds exact precision`);
    return key;
  }

  #recall(node: PickleNode): void {
    this.work.heapBudget?.charge(SLOT_BYTES);
    this.#stack.push(node);
  }

  #push(node: PickleNode): void {
    this.work.heapBudget?.charge(nodeBytes(node));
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
          this.work.format,
          `Pickle memo entries exceed max_pickle_memo_entries (${String(this.work.budgets.max_pickle_memo_entries)}) ${this.#describe()}`,
          {
            name: "max_pickle_memo_entries",
            maximum: this.work.budgets.max_pickle_memo_entries,
          },
          this.#where(),
        ),
      );
      this.work.heapBudget?.charge(MEMO_BYTES);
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

  #reference(opcode: string, callable: PickleNode | undefined): void {
    const name = callable === undefined ? null : calleeName(callable);
    this.work.heapBudget?.charge(REFERENCE_BYTES + 2 * (name?.length ?? 0));
    this.references.push({
      offset: this.#at(this.#opcodeStart),
      opcode,
      name,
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
    if (target.kind === "list" || target.kind === "call") {
      this.work.heapBudget?.charge(SLOT_BYTES * items.length);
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
    let keys = this.#entryKeys.get(target);
    if (keys === undefined) {
      this.work.heapBudget?.charge(CONTAINER_BYTES);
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
      if (existing !== undefined)
        target.entries[existing] = [target.entries[existing]![0], entry[1]];
      else {
        if (chargeNew) this.work.reportBudget.charge(128);
        this.work.heapBudget?.charge(ENTRY_BYTES + textBytes(entry[0]));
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

  #readEmbedded(data: EmbeddedPickleData): void {
    const value =
      data.kind === "raw" ? this.#skipRawArray(data) : this.#walkNested();
    this.#embedded = undefined;
    this.#pop();
    this.#push(value);
  }

  #skipRawArray(
    data: EmbeddedPickleData & { readonly kind: "raw" },
  ): PickleNode {
    const availableBytes = this.#end - this.position;
    const padding = data.padded ? 1 + (this.#buffer[this.position] ?? 0) : 0;
    const requiredBytes = padding + data.length;
    if (requiredBytes > availableBytes) {
      if (!this.#final) throw NEED_MORE;
      throw truncatedInput(
        this.work.format,
        `Pickle array data ${this.#describe()} extends past the end of the file`,
        {
          ...this.#where(),
          field: "array_data",
          extent: { availableBytes, requiredBytes },
        },
      );
    }
    if (this.rawArrays.count === 0)
      this.rawArrays.firstOffset = this.#at(this.position + padding);
    this.rawArrays.count++;
    this.rawArrays.bytes += data.length;
    this.position += requiredBytes;
    return { kind: "buffer" };
  }

  #walkNested(): PickleNode {
    const nested = (this.#nestedWalker ??= new PickleWalker(
      { ...this.site, fileOffset: this.#at(this.position) },
      this.work,
    ));
    const bytes = this.#buffer.subarray(this.position, this.#end);
    if (!nested.feed(bytes, this.#final)) throw NEED_MORE;
    this.#nestedWalker = undefined;
    this.nested.push(nested);
    for (const node of nested.persistent) this.persistent.push(node);
    this.position += nested.position;
    return nested.result!;
  }

  #step(): void {
    const code = this.#u8();
    const name = OPCODES[code];
    if (name === undefined)
      throw this.malformed(`Unknown pickle opcode 0x${byteToHex(code)}`);
    switch (code) {
      case 0x80: {
        const protocol = this.#u8();
        if (protocol > 5)
          throw unsupportedInput(
            this.work.format,
            `Pickle protocol ${String(protocol)} ${this.#describe()} is newer than protocol 5`,
            this.#where(),
          );
        this.#count(code);
        this.protocol ??= protocol;
        return;
      }
      case 0x95: {
        const length = this.#length64();
        this.#checkAvailable(length);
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
        this.work.format,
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
    this.trailingValues = this.#stack.length;
    this.#stack = [];
    this.result = value;
  }

  #operation(code: number, name: string): () => void {
    const push = (node: PickleNode) => () => this.#push(node);
    switch (code) {
      case 0x28:
        return () => {
          this.work.heapBudget?.charge(SLOT_BYTES);
          this.#marks.push(this.#stack.length);
        };
      case 0x30:
        return () => {
          if (this.#stack.length > (this.#marks.at(-1) ?? 0)) this.#pop();
          else this.#popMark();
        };
      case 0x31:
        return () => void this.#popMark();
      case 0x32:
        return () => this.#recall(this.#top());
      case 0x46: {
        const value = decimalFloat(this.#line().toString("latin1").trim());
        if (value === undefined)
          throw this.malformed("Pickle FLOAT argument is not a decimal float");
        return push({ kind: "float", value });
      }
      case 0x47:
        return push({
          kind: "float",
          value: new BinaryReader(this.#bytes(8), false, this.work.format).f64(
            0,
          ),
        });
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
          this.work.heapBudget?.charge(SLOT_BYTES * items.length);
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
        return () => this.#recall(this.#memoGet(key));
      }
      case 0x68: {
        const key = this.#u8();
        return () => this.#recall(this.#memoGet(key));
      }
      case 0x6a: {
        const key = this.#u32();
        return () => this.#recall(this.#memoGet(key));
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
          if (target.kind === "call") {
            this.work.heapBudget?.charge(SLOT_BYTES);
            target.states.push(state);
            this.#embedded = this.embeddedData?.(target);
          }
        };
      default:
        throw this.malformed(`Pickle opcode ${name} is not handled`);
    }
  }

  #quoted(line: Buffer): string {
    const text = line.toString("latin1");
    const quote = text[0];
    if (
      text.length < 2 ||
      (quote !== "'" && quote !== '"') ||
      text.at(-1) !== quote
    )
      throw this.malformed("Pickle STRING argument is not quoted");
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

const entryIdentity = (key: PickleNode): string | PickleNode | undefined => {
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
    case "float":
      if (Number.isInteger(key.value))
        return `i${BigInt(key.value).toString()}`;
      return Number.isNaN(key.value) ? key : `f${key.value.toString()}`;
    case "none":
      return "n";
    default:
      return undefined;
  }
};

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

const identityText = (text: string): string => text.replaceAll("\\", "\\\\");

const identityPoint = (point: number): string =>
  point >= 0xd800 && point <= 0xdfff
    ? `\\u${point.toString(16).padStart(4, "0")}`
    : identityText(String.fromCodePoint(point));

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

export const calleeName = (node: PickleNode): string | null =>
  node.kind === "global" ? node.name : null;

export const pickleOpcodeName = (code: number): string =>
  OPCODES[code] ?? `0x${code.toString(16)}`;

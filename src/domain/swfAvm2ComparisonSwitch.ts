import type { AbcPools } from "./swfAbc.js";
import { integerValue, isIntegerPush, numberLiteral } from "./swfAvm2Values.js";
import { AbcCursor } from "./swfAbcCursor.js";
import type { Avm2Locals } from "./swfAvm2Locals.js";
import { ScriptStop, type ScriptExpressions } from "./swfScriptExpressions.js";

interface Arm {
  offset: number;
  value: string | number | undefined;
}

interface Table {
  arms: Arm[];
  start: number;
  end: number;
  limit: number;
}

const destination = (input: AbcCursor) => {
  const delta = input.signed24();
  return input.offset + delta;
};

const selectorRegister = (input: AbcCursor) => {
  const op = input.byte();
  if (op === 0x62) return input.uint();
  return op >= 0xd0 && op <= 0xd3 ? op - 0xd0 : undefined;
};

const caseValue = (op: number, input: AbcCursor, pools: AbcPools) => {
  if (isIntegerPush(op)) return integerValue(op, input, pools);
  if (op === 0x2c) return input.index(pools.strings, false);
  if (op !== 0x2f) return;
  const value = input.index(pools.doubles, false);
  return Number.isFinite(value) ? value : undefined;
};

const readArm = (input: AbcCursor, pools: AbcPools) => {
  const op = input.byte();
  if (op === 0x10) return { offset: destination(input), value: undefined };
  const value = caseValue(op, input, pools);
  if (value === undefined) return;
  const register = selectorRegister(input);
  if (register === undefined || input.byte() !== 0x19) return;
  return { offset: destination(input), value, register };
};

export class ComparisonSwitch {
  readonly #mark: number;
  readonly #lines: string[];
  #index = 0;
  #exit: number | undefined;

  private constructor(
    readonly source: ScriptExpressions,
    readonly strings: readonly string[],
    readonly table: Table,
    selector: string,
  ) {
    this.#mark = source.statements.length;
    this.#lines = [`switch (${selector}) {`];
  }

  static read(
    input: AbcCursor,
    table: number,
    limit: number,
    context: {
      locals: Avm2Locals;
      pools: AbcPools;
      maxStack: number;
    },
  ) {
    const { locals, pools, maxStack } = context;
    const { strings } = pools;
    const cursor = new AbcCursor(input.reader);
    cursor.offset = table;
    let register: number | undefined;
    const arms: Arm[] = [];
    const seen = new Set<string | number>();
    let end = table;
    while (cursor.offset < limit) {
      cursor.skipDebug(strings, limit);
      if (cursor.offset >= limit) break;
      const arm = readArm(cursor, pools);
      if (!arm || cursor.offset > limit) break;
      const { offset, value } = arm;
      const previous = arms.at(-1);
      if (
        (previous ? offset <= previous.offset : offset !== input.offset) ||
        offset >= table ||
        input.reader.bytes[offset] !== 0x09
      )
        break;
      if (value === undefined && arms.length < 2) return;
      arms.push({ offset, value });
      end = cursor.offset;
      if (value === undefined) break;
      if (seen.has(value)) return;
      if (seen.size >= 4096) throw new ScriptStop("limited", table);
      seen.add(value);
      register ??= arm.register;
      if (register !== arm.register) return;
    }
    if (arms.length < 2 || register === undefined) return;
    if (maxStack < 2) throw new ScriptStop("malformed", table);
    return new ComparisonSwitch(
      locals.source,
      strings,
      { arms, start: table, end, limit },
      locals.read(register),
    );
  }

  beforeInstruction() {
    const next = this.table.arms[this.#index]?.offset ?? this.table.start;
    if (this.source.offset > next) throw new ScriptStop("malformed", next);
    if (this.source.offset === this.table.start)
      throw new ScriptStop("unsupported", this.table.start);
  }

  #body() {
    if (this.source.stack.length)
      throw new ScriptStop("unsupported", this.source.offset);
    const text = this.source.statements.splice(this.#mark).join("\n");
    if (text) this.#lines.push("    " + text.replaceAll("\n", "\n    "));
  }

  label() {
    const arm = this.table.arms[this.#index++];
    if (arm?.offset !== this.source.offset)
      throw new ScriptStop("unsupported", this.source.offset);
    this.#body();
    const { value } = arm;
    if (value === undefined) this.#lines.push("  default:");
    else {
      const label =
        typeof value === "string"
          ? this.source.string(value).text
          : numberLiteral(value);
      this.#lines.push("  case " + label + ":");
    }
  }

  jump(input: AbcCursor, target: number) {
    if (this.#exit === undefined) {
      if (target < this.table.end || target > this.table.limit)
        throw new ScriptStop("unsupported", this.source.offset);
      const tail = new AbcCursor(input.reader);
      tail.offset = this.table.end;
      tail.skipDebug(this.strings, target);
      if (tail.offset !== target)
        throw new ScriptStop("unsupported", this.source.offset);
      this.#exit = target;
    }
    const next = this.table.arms[this.#index]?.offset;
    const boundary = next ?? this.table.start;
    input.skipDebug(this.strings, boundary);
    if (input.offset !== boundary || target !== this.#exit)
      throw new ScriptStop("unsupported", this.source.offset);
    this.source.emit("break;");
    if (next !== undefined) return false;
    this.#body();
    this.source.emit([...this.#lines, "}"].join("\n"));
    input.offset = target;
    return true;
  }
}

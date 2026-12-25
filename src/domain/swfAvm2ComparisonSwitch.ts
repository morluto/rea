import { AbcCursor } from "./swfAbcCursor.js";
import type { Avm2Locals } from "./swfAvm2Locals.js";
import { ScriptStop, type ScriptExpressions } from "./swfScriptExpressions.js";

interface Arm {
  offset: number;
  label: string;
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
      strings: readonly string[];
      maxStack: number;
    },
  ) {
    const { locals, strings, maxStack } = context;
    const cursor = new AbcCursor(input.reader);
    cursor.offset = table;
    let register: number | undefined;
    const arms: Arm[] = [];
    const seen = new Set<number>();
    while (cursor.offset < limit) {
      cursor.skipDebug(strings, limit);
      if (cursor.offset >= limit) return;
      const op = cursor.byte();
      let label: string;
      if (op === 0x24) {
        const value = (cursor.byte() << 24) >> 24;
        if (seen.has(value)) return;
        seen.add(value);
        const id = selectorRegister(cursor);
        if (id === undefined) return;
        register ??= id;
        if (id !== register || cursor.byte() !== 0x19) return;
        label = `case ${value}:`;
      } else if (op === 0x10 && arms.length >= 2) label = "default:";
      else return;
      const offset = destination(cursor);
      const previous = arms.at(-1);
      if (
        (previous ? offset <= previous.offset : offset !== input.offset) ||
        offset >= table ||
        input.reader.bytes[offset] !== 0x09
      )
        return;
      arms.push({ offset, label });
      if (op === 0x10 && cursor.offset <= limit && register !== undefined) {
        if (maxStack < 2) throw new ScriptStop("malformed", table);
        return new ComparisonSwitch(
          locals.source,
          strings,
          { arms, start: table, end: cursor.offset, limit },
          locals.read(register),
        );
      }
    }
    return;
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
    this.#lines.push("  " + arm.label);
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

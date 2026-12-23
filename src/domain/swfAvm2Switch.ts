import type { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop, type ScriptExpressions } from "./swfScriptExpressions.js";

const readTargets = (input: AbcCursor, start: number) => {
  const fallback = start + input.signed24();
  const count = input.uint() + 1;
  const length = input.reader.bytes.length;
  if (3 * count > length - input.offset)
    throw new ScriptStop("malformed", start);
  if (count > 4096) throw new ScriptStop("limited", start);
  const end = input.offset + 3 * count;
  const labels = new Map<number, string[]>();
  const add = (at: number, label: string) => {
    if (at < 0 || at >= length || (at > start && at < end))
      throw new ScriptStop("malformed", start);
    if (at <= start) throw new ScriptStop("unsupported", start);
    const group = labels.get(at);
    if (group) group.push(label);
    else labels.set(at, [label]);
  };
  for (let i = 0; i < count; i++) add(start + input.signed24(), `  case ${i}:`);
  add(fallback, "  default:");
  const arms = [...labels].sort(([left], [right]) => left - right);
  if (arms[0]![0] !== end) throw new ScriptStop("unsupported", start);
  return arms;
};

export class Avm2Switch {
  readonly #arms: ReturnType<typeof readTargets>;
  readonly #mark: number;
  readonly #lines: string[];
  #index = 0;

  constructor(
    readonly source: ScriptExpressions,
    input: AbcCursor,
  ) {
    this.#arms = readTargets(input, source.offset);
    this.#mark = source.statements.length;
    this.#lines = [`switch (${source.pop().text}) {`];
    if (source.stack.length) throw new ScriptStop("unsupported", source.offset);
  }

  checkBranch(input: AbcCursor, target: number) {
    const end =
      this.#arms[this.#index + 1]?.[0] ?? input.reader.bytes.length - 1;
    if (target <= input.offset || target >= end)
      throw new ScriptStop("unsupported", this.source.offset);
  }

  beforeInstruction() {
    const next = this.#arms[this.#index + 1]?.[0];
    if (next === undefined || this.source.offset < next) return;
    if (this.source.offset !== next) throw new ScriptStop("malformed", next);
    throw new ScriptStop("unsupported", next);
  }

  #skipDeadJump(input: AbcCursor, next?: number) {
    const jump = input.offset;
    const length = input.reader.bytes.length;
    if (next !== undefined && jump + 4 !== next)
      throw new ScriptStop("unsupported", jump);
    if (input.byte() !== 0x10) throw new ScriptStop("unsupported", jump);
    if (jump + 4 > length) throw new ScriptStop("malformed", jump);
    const target = jump + 4 + input.signed24();
    if (target < 0 || target > length) throw new ScriptStop("malformed", jump);
    if (
      target !== length &&
      !(target === length - 1 && input.reader.u8(target) === 0x47)
    )
      throw new ScriptStop("unsupported", jump);
  }

  #closeArm() {
    const source = this.source;
    const [, labels] = this.#arms[this.#index++]!;
    const body = source.statements.splice(this.#mark).join("\n");
    this.#lines.push(...labels, "    " + body.replaceAll("\n", "\n    "));
    return this.#arms[this.#index]?.[0];
  }

  breakTo(input: AbcCursor, target: number) {
    const next = this.#arms[this.#index + 1]?.[0];
    const source = this.source;
    if (next !== undefined && input.offset > next)
      throw new ScriptStop("malformed", next);
    if (
      target !== input.reader.bytes.length - 1 ||
      input.reader.u8(target) !== 0x47 ||
      input.offset !== (next ?? target)
    )
      throw new ScriptStop("unsupported", source.offset);
    source.emit("break;");
    this.#closeArm();
    if (next !== undefined) return false;
    source.emit([...this.#lines, "}"].join("\n"));
    return true;
  }

  afterReturn(input: AbcCursor) {
    const source = this.source;
    const next = this.#closeArm();
    const length = input.reader.bytes.length;
    if (next === undefined) {
      if (input.offset < length && input.reader.u8(input.offset) === 0x10)
        this.#skipDeadJump(input);
      if (
        input.offset !== length &&
        !(input.offset + 1 === length && input.byte() === 0x47)
      )
        throw new ScriptStop("unsupported", source.offset);
      source.emit([...this.#lines, "}"].join("\n"));
      return true;
    }
    if (input.offset > next) throw new ScriptStop("malformed", next);
    if (input.offset !== next) this.#skipDeadJump(input, next);
    return false;
  }
}

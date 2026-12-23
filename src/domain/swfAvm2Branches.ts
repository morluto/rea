import { Avm2Switch } from "./swfAvm2Switch.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop, type ScriptExpressions } from "./swfActionSource.js";

const negatedComparisons = ["<", "<=", ">", ">="] as const;
const comparisons = ["==", "!=", "<", "<=", ">", ">=", "===", "!=="] as const;

interface JumpToTest {
  label: number;
  test: number;
  mark: number;
  body?: string;
}

interface Arm {
  start: number;
  label: number | undefined;
  end: number;
  condition: string;
  mark: number;
  first?: string;
  loop?: boolean;
}

const block = (text: string) =>
  text ? `{\n  ${text.replaceAll("\n", "\n  ")}\n}` : "{}";

const branchTarget = (input: AbcCursor) => {
  const delta = input.signed24();
  return input.offset + delta;
};

export class Avm2Branches {
  readonly #arms: Arm[] = [];
  #switch: Avm2Switch | undefined;
  #testStart = 0;
  #label: number | undefined;
  #loop: JumpToTest | undefined;

  constructor(readonly source: ScriptExpressions) {}

  get active(): boolean {
    if (this.#loop) return true;
    return this.#switch !== undefined || this.#arms.length !== 0;
  }

  startSwitch(input: AbcCursor) {
    if (this.active) throw new ScriptStop("unsupported", this.source.offset);
    this.#switch = new Avm2Switch(this.source, input);
  }

  #requireEmpty() {
    if (this.source.stack.length)
      throw new ScriptStop("unsupported", this.source.offset);
  }

  beforeInstruction() {
    if (this.#switch) return this.#switch.beforeInstruction();
    const source = this.source;
    const loop = this.#loop;
    if (loop) {
      if (loop.body === undefined && source.offset >= loop.test) {
        if (source.offset !== loop.test)
          throw new ScriptStop("malformed", loop.test);
        this.#requireEmpty();
        loop.body = block(source.statements.splice(loop.mark).join("\n"));
      }
      if (loop.body !== undefined && source.statements.length !== loop.mark)
        throw new ScriptStop("unsupported", source.offset);
      return;
    }
    let arm = this.#arms.at(-1);
    while (arm && source.offset >= arm.end) {
      if (source.offset !== arm.end) throw new ScriptStop("malformed", arm.end);
      this.#requireEmpty();
      const statements = block(source.statements.splice(arm.mark).join("\n"));
      const arms =
        arm.first === undefined
          ? statements
          : `${arm.first} else ${statements}`;
      source.emit(`${arm.loop ? "while" : "if"} (${arm.condition}) ${arms}`);
      this.#arms.pop();
      this.#label = undefined;
      arm = this.#arms.at(-1);
    }
    if (!source.stack.length) this.#testStart = source.offset;
  }

  markLabel() {
    if (this.#loop && this.source.offset !== this.#loop.label)
      throw new ScriptStop("unsupported", this.source.offset);
    if (!this.source.stack.length) this.#label = this.source.offset;
  }

  afterReturn(input: AbcCursor) {
    if (this.#switch) return this.#switch.afterReturn(input);
    if (this.#loop) throw new ScriptStop("unsupported", this.source.offset);
    const arm = this.#arms.at(-1);
    if (!arm || input.offset === arm.end) return false;
    if (input.offset > arm.end) throw new ScriptStop("malformed", arm.end);
    if (input.offset + 4 !== arm.end || input.byte() !== 0x10)
      throw new ScriptStop("unsupported", this.source.offset);
    const target = branchTarget(input);
    const end = input.reader.bytes.length;
    if (target < 0 || target > end)
      throw new ScriptStop("malformed", input.offset - 4);
    const finalVoid = target === end - 1 && input.reader.u8(target) === 0x47;
    const enclosingEnd = this.#arms.at(-2)?.end;
    if (
      target <= input.offset ||
      (target !== end && !finalVoid && target !== enclosingEnd)
    )
      throw new ScriptStop("unsupported", input.offset - 4);
    return false;
  }

  #condition(op: number, whenTaken: boolean) {
    const negated = negatedComparisons[op - 0x0c];
    const operator = negated ?? comparisons[op - 0x13];
    if (operator) this.source.binary(operator);
    const test = this.source.pop().text;
    this.#requireEmpty();
    const jumpOnFalse = negated !== undefined || op === 0x12;
    const invert = whenTaken ? jumpOnFalse : !jumpOnFalse;
    return invert ? `!(${test})` : test;
  }

  branch(op: number, input: AbcCursor) {
    if (this.#switch) throw new ScriptStop("unsupported", this.source.offset);
    const source = this.source;
    const target = branchTarget(input);
    const parent = this.#arms.at(-1);
    if (target < 0 || target >= input.reader.bytes.length)
      throw new ScriptStop("malformed", source.offset);
    const loop = this.#loop;
    if (loop) {
      if (op === 0x10 || loop.body === undefined || target !== loop.label)
        throw new ScriptStop("unsupported", source.offset);
      source.emit(`while (${this.#condition(op, true)}) ${loop.body}`);
      this.#loop = undefined;
      this.#label = undefined;
      return;
    }
    if (op === 0x10) {
      if (
        !parent &&
        target > input.offset &&
        input.reader.u8(input.offset) === 0x09
      ) {
        this.#requireEmpty();
        this.#loop = {
          label: input.offset,
          test: target,
          mark: source.statements.length,
        };
        return;
      }
      if (!parent || parent.end !== input.offset || parent.first !== undefined)
        throw new ScriptStop("unsupported", source.offset);
      this.#requireEmpty();
      if (target === parent.start || target === parent.label) {
        parent.loop = true;
        return;
      }
      const outer = this.#arms.at(-2);
      if (target <= input.offset || (outer && target > outer.end))
        throw new ScriptStop("unsupported", source.offset);
      parent.first = block(source.statements.splice(parent.mark).join("\n"));
      parent.end = target;
      return;
    }
    if (target <= input.offset || (parent && target > parent.end))
      throw new ScriptStop("unsupported", source.offset);
    if (this.#arms.length >= 32) throw new ScriptStop("limited", source.offset);
    this.#arms.push({
      start: this.#testStart,
      label: this.#label === this.#testStart - 1 ? this.#label : undefined,
      end: target,
      condition: this.#condition(op, false),
      mark: source.statements.length,
    });
  }
}

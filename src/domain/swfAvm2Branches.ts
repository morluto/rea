import { Avm2Switch } from "./swfAvm2Switch.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop, type ScriptExpressions } from "./swfActionSource.js";

const negatedComparisons = ["<", "<=", ">", ">="] as const;
const comparisons = ["==", "!=", "<", "<=", ">", ">=", "===", "!=="] as const;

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

  constructor(readonly source: ScriptExpressions) {}

  get active(): boolean {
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
    if (!this.source.stack.length) this.#label = this.source.offset;
  }

  afterReturn(input: AbcCursor) {
    if (this.#switch) return this.#switch.afterReturn(input);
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

  branch(op: number, input: AbcCursor) {
    if (this.#switch) throw new ScriptStop("unsupported", this.source.offset);
    const source = this.source;
    const target = branchTarget(input);
    const parent = this.#arms.at(-1);
    if (target < 0 || target >= input.reader.bytes.length)
      throw new ScriptStop("malformed", source.offset);
    if (op === 0x10) {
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
    const negated = negatedComparisons[op - 0x0c];
    const operator = negated ?? comparisons[op - 0x13];
    if (operator) source.binary(operator);
    const test = source.pop().text;
    this.#requireEmpty();
    this.#arms.push({
      start: this.#testStart,
      label: this.#label === this.#testStart - 1 ? this.#label : undefined,
      end: target,
      condition: negated !== undefined || op === 0x12 ? test : `!(${test})`,
      mark: source.statements.length,
    });
  }
}

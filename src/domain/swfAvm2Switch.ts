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
  return [...labels].sort(([left], [right]) => left - right);
};

export class Avm2Switch {
  readonly #arms: ReturnType<typeof readTargets>;
  readonly #mark: number;
  readonly #depth: number;
  readonly #directParent: Avm2Switch | undefined;
  readonly #end: number | undefined;
  readonly #lines: string[];
  #index = 0;
  #exit: { target: number; returnsVoid: boolean } | undefined;
  #deadExit: { target: number; jump: number } | undefined;

  constructor(
    readonly source: ScriptExpressions,
    readonly strings: readonly string[],
    input: AbcCursor,
    readonly guardDepth: number,
    readonly bounds: {
      guardEnd: number | undefined;
      loopTest: number | undefined;
    },
    readonly parent?: Avm2Switch,
    suspended?: Avm2Switch,
  ) {
    const outer = parent ?? suspended;
    this.#depth = outer ? outer.#depth + 1 : 1;
    if (this.#depth > 32) throw new ScriptStop("limited", source.offset);
    this.#directParent = parent?.guardDepth === guardDepth ? parent : undefined;
    this.#end = this.#directParent
      ? this.#directParent.armEnd
      : (bounds.guardEnd ?? bounds.loopTest);
    this.#arms = readTargets(input, source.offset);
    if (this.#end !== undefined && this.#arms.at(-1)![0] >= this.#end)
      throw new ScriptStop("unsupported", source.offset);
    const first = this.#arms[0]![0];
    input.skipDebug(strings, first);
    if (input.offset !== first)
      throw new ScriptStop("unsupported", source.offset);
    this.#mark = source.statements.length;
    this.#lines = [`switch (${source.pop().text}) {`];
    if (source.stack.length) throw new ScriptStop("unsupported", source.offset);
  }

  get #continuation() {
    return this.#exit?.returnsVoid ? undefined : this.#exit?.target;
  }

  get #boundary() {
    return this.#arms[this.#index + 1]?.[0] ?? this.#continuation;
  }

  isFinalExit(target: number) {
    return (
      this.#index + 1 === this.#arms.length && target === this.#exit?.target
    );
  }

  get armEnd() {
    return this.#boundary ?? this.#end;
  }

  checkBranch(input: AbcCursor, target: number, guardEnd?: number) {
    if (
      guardEnd === target &&
      target === this.#end &&
      !this.#directParent &&
      this.#index + 1 === this.#arms.length &&
      this.#deadExit?.target === target
    ) {
      this.#exit = { target, returnsVoid: false };
      this.#deadExit = undefined;
    }
    const end = this.armEnd ?? input.reader.bytes.length - 1;
    if (
      target <= input.offset ||
      target > end ||
      (target === end && !this.isFinalExit(target))
    )
      throw new ScriptStop("unsupported", this.source.offset);
  }

  beforeInstruction(hasOpenBranch: boolean) {
    const next = this.#boundary;
    const source = this.source;
    if (
      this.#end !== undefined &&
      next === undefined &&
      source.offset >= this.#end
    )
      throw new ScriptStop("unsupported", this.#end);
    if (next === undefined || source.offset < next) return false;
    if (source.offset !== next) throw new ScriptStop("malformed", next);
    if (
      hasOpenBranch ||
      source.statements.length === this.#mark ||
      source.stack.length
    )
      throw new ScriptStop("unsupported", next);
    if (this.#closeArm() !== undefined) return false;
    this.#finish();
    return true;
  }

  #finish() {
    this.source.emit([...this.#lines, "}"].join("\n"));
  }

  deadExit(
    input: AbcCursor,
    target: number,
    hasNext = this.#index + 1 < this.#arms.length,
  ) {
    if (target === this.#exit?.target) return true;
    if (
      this.#exit !== undefined ||
      !hasNext ||
      target <= this.#arms.at(-1)![0] ||
      target >= input.reader.bytes.length - 1
    )
      return false;
    const jump = input.offset - 4;
    if (this.#deadExit && this.#deadExit.target !== target)
      throw new ScriptStop("unsupported", jump);
    this.#deadExit ??= { target, jump };
    return true;
  }

  #skipDeadJump(input: AbcCursor, next?: number, allowNext = false) {
    const jump = input.offset;
    const length = input.reader.bytes.length;
    if (next !== undefined && jump + 4 !== next)
      throw new ScriptStop("unsupported", jump);
    if (input.byte() !== 0x10) throw new ScriptStop("unsupported", jump);
    if (jump + 4 > length) throw new ScriptStop("malformed", jump);
    const target = jump + 4 + input.signed24();
    if (target < 0 || target > length) throw new ScriptStop("malformed", jump);
    if (allowNext && target === next) return;
    if (next === undefined && !this.#exit && target === this.bounds.guardEnd)
      return;
    if (this.#end !== undefined && target > this.#end)
      throw new ScriptStop("unsupported", jump);
    if (
      target !== length &&
      !(target === length - 1 && input.reader.u8(target) === 0x47) &&
      !this.deadExit(input, target, next !== undefined)
    )
      throw new ScriptStop("unsupported", jump);
  }

  #closeArm() {
    const source = this.source;
    const [, labels] = this.#arms[this.#index++]!;
    const body = source.statements.splice(this.#mark).join("\n");
    this.#lines.push(...labels);
    if (body) this.#lines.push("    " + body.replaceAll("\n", "\n    "));
    return this.#arms[this.#index]?.[0];
  }

  jumpFromCase(input: AbcCursor, target: number, statement: string) {
    const end = this.#continuation ?? this.#end;
    if (end === undefined || end >= target) return false;
    const next = this.#arms[this.#index + 1]?.[0];
    if (next === undefined) {
      if (this.#continuation !== input.offset) return false;
      this.source.emit(statement);
      return true;
    }
    if (input.offset > next) throw new ScriptStop("malformed", next);
    if (input.offset < next) this.#skipDeadJump(input, next, true);
    this.source.emit(statement);
    this.#closeArm();
    return true;
  }

  breakTo(input: AbcCursor, target: number): Avm2Switch | undefined {
    const next = this.#arms[this.#index + 1]?.[0];
    const source = this.source;
    if (next !== undefined && input.offset > next)
      throw new ScriptStop("malformed", next);
    if (
      this.#directParent &&
      next === undefined &&
      this.#exit === undefined &&
      input.offset === this.#end &&
      target === this.#directParent.#exit?.target &&
      (!this.#deadExit || this.#deadExit.target === source.offset)
    ) {
      this.#closeArm();
      this.#finish();
      return this.#directParent.breakTo(input, target);
    }
    const last = input.reader.bytes.length - 1;
    const returnsVoid = target === last && input.reader.u8(last) === 0x47;
    if (
      (this.#directParent &&
        ((target === this.#end &&
          target !== this.#directParent.#continuation) ||
          returnsVoid)) ||
      (this.#end !== undefined && target > this.#end) ||
      (!returnsVoid && (target <= this.#arms.at(-1)![0] || target >= last)) ||
      (this.#exit !== undefined && this.#exit.target !== target) ||
      (this.#deadExit && this.#deadExit.target !== target) ||
      input.offset !== (next ?? target)
    )
      throw new ScriptStop("unsupported", source.offset);
    this.#deadExit = undefined;
    this.#exit = {
      target,
      returnsVoid: returnsVoid && target !== this.bounds.guardEnd,
    };
    source.emit("break;");
    this.#closeArm();
    if (next !== undefined) return this;
    this.#finish();
    return this.parent;
  }

  afterReturn(input: AbcCursor) {
    const source = this.source;
    if (source.stack.length) throw new ScriptStop("unsupported", source.offset);
    const next = this.#closeArm();
    const length = input.reader.bytes.length;
    if (next === undefined) {
      if (
        this.#deadExit?.target === input.offset &&
        input.offset + 4 === this.bounds.guardEnd &&
        input.reader.bytes[input.offset] === 0x10
      ) {
        this.#finish();
        return "resume";
      }
      if (
        this.#deadExit &&
        this.#deadExit.target !== this.bounds.guardEnd &&
        !(
          this.#directParent &&
          this.#deadExit.target === input.offset &&
          input.offset + 4 === this.#end &&
          input.reader.bytes[input.offset] === 0x10
        )
      )
        throw new ScriptStop("unsupported", this.#deadExit.jump);
      if (this.#directParent && this.#exit === undefined) {
        if (this.#end !== undefined && input.offset > this.#end)
          throw new ScriptStop("malformed", this.#end);
        this.#finish();
        return true;
      }
      const resume = this.#exit?.target ?? this.bounds.guardEnd;
      if (
        input.offset !== resume &&
        input.offset < length &&
        input.reader.u8(input.offset) === 0x10
      )
        this.#skipDeadJump(input);
      if (resume !== undefined && !this.#exit?.returnsVoid) {
        if (input.offset !== resume)
          throw new ScriptStop("unsupported", source.offset);
        this.#finish();
        return "resume";
      }
      if (
        this.#end !== undefined ||
        (input.offset !== length &&
          !(input.offset + 1 === length && input.byte() === 0x47))
      )
        throw new ScriptStop("unsupported", source.offset);
      this.#finish();
      return true;
    }
    if (input.offset > next) throw new ScriptStop("malformed", next);
    input.skipDebug(this.strings, next);
    if (input.offset !== next) this.#skipDeadJump(input, next);
    return false;
  }
}

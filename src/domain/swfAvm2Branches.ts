import type { AbcPools } from "./swfAbc.js";
import { ComparisonSwitch } from "./swfAvm2ComparisonSwitch.js";
import type { Avm2Locals } from "./swfAvm2Locals.js";
import { Avm2Switch } from "./swfAvm2Switch.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop, type ScriptExpressions } from "./swfScriptExpressions.js";

const negatedComparisons = ["<", "<=", ">", ">="] as const;
const comparisons = ["==", "!=", "<", "<=", ">", ">=", "===", "!=="] as const;

interface JumpToTest {
  enclosing: Avm2Switch | undefined;
  depth: number;
  label: number;
  test: number;
  testOp: number;
  end: number;
  mark: number;
  body?: string;
  exit?: number;
  named?: boolean;
}

interface Arm {
  body: number;
  start: number;
  testMark: number;
  label: number | undefined;
  end: number;
  condition: string;
  match?: string;
  shared?: boolean;
  mark: number;
  depth: number;
  saved: ScriptExpressions["stack"][number] | undefined;
  first?: { kind: "statements" | "value" | "default"; text: string };
  loop?: boolean;
  pendingExit?: number;
}

export const block = (text: string) =>
  text ? `{\n  ${text.replaceAll("\n", "\n  ")}\n}` : "{}";

const branchTarget = (input: AbcCursor) => {
  const delta = input.signed24();
  return input.offset + delta;
};

const skipsSibling = (input: AbcCursor, arm: Arm, join: number | undefined) => {
  if (
    arm.first ||
    input.offset + 4 !== arm.end ||
    join === undefined ||
    arm.end >= join
  )
    return false;
  const check = new AbcCursor(input.reader);
  check.offset = input.offset;
  return check.byte() === 0x10 && branchTarget(check) === join;
};

const skipsAlternateJump = (
  input: AbcCursor,
  arm: Arm,
  strings: readonly string[],
) => {
  if (arm.first || input.offset + 4 !== arm.end) return false;
  const alternate = new AbcCursor(input.reader);
  alternate.offset = arm.end;
  alternate.skipDebug(strings);
  return (
    input.reader.bytes[alternate.offset] === 0x10 &&
    skipsSibling(input, arm, alternate.offset + 4)
  );
};

const exitsBottomTest = (
  input: AbcCursor,
  target: number,
  loop: JumpToTest,
) => {
  if (
    loop.test !== loop.label + 1 ||
    target <= input.offset + 4 ||
    target > loop.end
  )
    return false;
  const check = new AbcCursor(input.reader);
  check.offset = target - 4;
  const op = check.byte();
  return (
    op >= 0x0c &&
    op <= 0x1a &&
    op !== 0x10 &&
    branchTarget(check) === loop.label
  );
};

export class Avm2Branches {
  readonly #arms: Arm[] = [];
  #switch: Avm2Switch | undefined;
  #comparison: ComparisonSwitch | undefined;
  #guardJoin: { target: number; jump: number } | undefined;
  #lastKill = -1;
  #testStart = 0;
  #testMark = 0;
  #label: number | undefined;
  readonly #loops: JumpToTest[] = [];

  get #loop() {
    return this.#comparison ? undefined : this.#loops.at(-1);
  }

  constructor(
    readonly source: ScriptExpressions,
    readonly pools: AbcPools,
    readonly allowEnd = false,
  ) {}

  get active(): boolean {
    if (this.#loop || this.#comparison) return true;
    return this.#switch !== undefined || this.#arms.length !== 0;
  }

  get loopBodyEnd() {
    const loop = this.#loop;
    if (
      loop &&
      loop.body === undefined &&
      !this.#switch &&
      !this.#guardJoin &&
      this.#arms.length === loop.depth
    )
      return loop.test;
    return undefined;
  }

  get singleGuardEnd() {
    if (this.#loop || this.#switch || this.#arms.length !== 1) return undefined;
    const arm = this.#arms[0]!;
    return arm.first || arm.depth || arm.loop ? undefined : arm.end;
  }

  get startsLoopTest() {
    return this.#loop?.testOp === this.source.offset;
  }

  afterDebug(input: AbcCursor) {
    const loop = this.#loop;
    if (loop && this.startsLoopTest) loop.testOp = input.offset;
  }

  #arm(distance = 1) {
    const index = this.#arms.length - distance;
    return index < (this.#switch?.guardDepth ?? 0)
      ? undefined
      : this.#arms[index];
  }

  startSwitch(input: AbcCursor) {
    if (this.#comparison)
      throw new ScriptStop("unsupported", this.source.offset);
    const loop = this.#loop;
    const guard = this.#arm();
    if (
      this.#guardJoin ||
      loop?.body !== undefined ||
      (guard &&
        ((this.#switch &&
          (this.#switch.armEnd === undefined ||
            guard.end >= this.#switch.armEnd)) ||
          this.#arms.some(
            (arm) =>
              arm.depth ||
              arm.pendingExit !== undefined ||
              (arm.first && arm.first.kind !== "statements"),
          )))
    )
      throw new ScriptStop("unsupported", this.source.offset);
    const suspended = this.#loops.findLast(
      (entry) => entry.enclosing,
    )?.enclosing;
    this.#switch = new Avm2Switch(
      this.source,
      this.pools.strings,
      input,
      this.#arms.length,
      {
        guardEnd:
          !loop || this.#arms.length > loop.depth ? guard?.end : undefined,
        loopTest: loop?.test,
      },
      this.#switch,
      suspended,
    );
  }

  #requireEmpty() {
    if (this.source.stack.length)
      throw new ScriptStop("unsupported", this.source.offset);
  }

  #value(arm: Arm) {
    const { stack, statements, offset } = this.source;
    if (
      statements.length !== arm.mark ||
      stack.length !== arm.depth + 1 ||
      stack[arm.depth - 1] !== arm.saved
    )
      throw new ScriptStop("unsupported", offset);
    return this.source.pop().text;
  }

  #finishArm(arm: Arm) {
    if (arm.pendingExit !== undefined)
      throw new ScriptStop("unsupported", arm.pendingExit);
    const source = this.source;
    if (arm.first && arm.first.kind !== "statements") {
      const other = this.#value(arm);
      this.#testStart = arm.start;
      this.#testMark = arm.testMark;
      this.#label = arm.label;
      const [yes, no] =
        arm.first.kind === "value"
          ? [arm.first.text, other]
          : [other, arm.first.text];
      source.push(`(${arm.condition} ? ${yes} : ${no})`);
      return;
    }
    if (arm.depth !== 0) throw new ScriptStop("unsupported", source.offset);
    this.#requireEmpty();
    if (arm.loop && arm.testMark < arm.mark) {
      const lines = source.statements.splice(arm.testMark);
      lines.splice(
        arm.mark - arm.testMark,
        0,
        `if (!(${arm.condition})) { break; }`,
      );
      source.emit(`while (true) ${block(lines.join("\n"))}`);
      return;
    }
    const lines = source.statements.splice(arm.mark);
    const body = block(lines.join("\n"));
    const arms = arm.first
      ? arm.first.text + (lines.length ? ` else ${body}` : "")
      : body;
    source.emit(`${arm.loop ? "while" : "if"} (${arm.condition}) ${arms}`);
  }

  beforeInstruction() {
    if (this.#comparison) return this.#comparison.beforeInstruction();
    const source = this.source;
    if (this.#guardJoin && source.offset >= this.#guardJoin.target)
      throw new ScriptStop("unsupported", this.#guardJoin.jump);
    const loop = this.#loop;
    if (loop && source.offset >= loop.end)
      throw new ScriptStop(
        source.offset === loop.end ? "unsupported" : "malformed",
        loop.end,
      );
    for (;;) {
      const arm = this.#arm();
      if (arm && source.offset >= arm.end) {
        if (source.offset !== arm.end)
          throw new ScriptStop("malformed", arm.end);
        this.#label = undefined;
        this.#finishArm(arm);
        this.#arms.pop();
        continue;
      }
      if (
        !this.#switch?.beforeInstruction(
          arm !== undefined || this.#guardJoin !== undefined,
        )
      )
        break;
      this.#switch = this.#switch.parent;
    }
    if (loop) {
      if (loop.body === undefined && source.offset >= loop.test) {
        if (source.offset !== loop.test)
          throw new ScriptStop("malformed", loop.test);
        this.#requireEmpty();
        loop.body = block(source.statements.splice(loop.mark).join("\n"));
      }
      if (
        loop.body !== undefined &&
        loop.test !== loop.label + 1 &&
        source.statements.length !== loop.mark
      )
        throw new ScriptStop("unsupported", source.offset);
      if (loop.body !== undefined) return;
    }
    if (!source.stack.length) {
      this.#testStart = source.offset;
      this.#testMark = source.statements.length;
    }
  }

  canProtectThrough(resume: number) {
    if (!this.active) return true;
    const loop = this.#loop;
    return (
      loop !== undefined &&
      loop.body === undefined &&
      this.#arms.length === loop.depth &&
      resume <= loop.test
    );
  }

  startsGuard(end: number) {
    const arm = this.#arm();
    return (
      arm?.body === this.source.offset &&
      arm.end === end &&
      !arm.first &&
      !arm.depth
    );
  }

  markKill() {
    this.#lastKill = this.source.offset;
  }

  markLabel() {
    if (this.#comparison) return this.#comparison.label();
    if (this.#loop && this.source.offset !== this.#loop.label)
      throw new ScriptStop("unsupported", this.source.offset);
    if (!this.source.stack.length) this.#label = this.source.offset;
  }

  afterReturn(input: AbcCursor) {
    if (this.#comparison)
      throw new ScriptStop("unsupported", this.source.offset);
    if (this.#switch && !this.#arm()) {
      if (this.#guardJoin) {
        if (
          this.#guardJoin.target !== input.offset ||
          input.reader.bytes[input.offset] !== 0x10
        )
          throw new ScriptStop("unsupported", this.#guardJoin.jump);
        this.#guardJoin = undefined;
      }
      while (this.#switch) {
        const result = this.#switch.afterReturn(input);
        if (!result) return false;
        this.#switch = this.#switch.parent;
        if (result === "resume") return false;
      }
      return true;
    }
    const arm = this.#arm();
    const loop = this.#switch ? undefined : this.#loop;
    if (
      loop &&
      (loop.body !== undefined ||
        this.#arms.length <= loop.depth ||
        !arm ||
        arm.depth)
    )
      throw new ScriptStop("unsupported", this.source.offset);
    if (!arm) return false;
    const outer = this.#arm(2);
    if (input.offset === arm.end) {
      if (!outer && this.#guardJoin?.target === arm.end)
        this.#guardJoin = undefined;
      return false;
    }
    if (input.offset > arm.end) throw new ScriptStop("malformed", arm.end);
    if (input.offset + 4 !== arm.end || input.byte() !== 0x10)
      throw new ScriptStop("unsupported", this.source.offset);
    const target = branchTarget(input);
    const end = input.reader.bytes.length;
    if (target < 0 || target > end)
      throw new ScriptStop("malformed", input.offset - 4);
    if (loop) {
      if (target !== loop.test)
        throw new ScriptStop("unsupported", input.offset - 4);
      return false;
    }
    if (this.#switch && this.#loop && target > this.#loop.test)
      throw new ScriptStop("unsupported", input.offset - 4);
    const finalVoid = target === end - 1 && input.reader.u8(target) === 0x47;
    const jump = input.offset - 4;
    if (
      !outer &&
      target === input.offset &&
      (this.#guardJoin
        ? this.#guardJoin.target === target
        : this.#switch?.isFinalExit(target))
    ) {
      this.#guardJoin = undefined;
      return false;
    }
    if (target <= input.offset) throw new ScriptStop("unsupported", jump);
    if (target !== end && !finalVoid && target !== outer?.end) {
      if (!outer) {
        if (!this.#guardJoin && this.#switch?.deadExit(input, target))
          return false;
        this.#switch?.checkBranch(input, target);
        if (
          target >= end - 1 ||
          (this.#guardJoin && this.#guardJoin.target !== target)
        )
          throw new ScriptStop("unsupported", jump);
        this.#guardJoin ??= { target, jump };
      } else {
        if (target + 4 !== outer.end || input.reader.u8(target) !== 0x10)
          throw new ScriptStop("unsupported", jump);
        outer.pendingExit = target;
      }
    }
    if (arm.pendingExit === jump) delete arm.pendingExit;
    return false;
  }

  #condition(op: number) {
    const negated = negatedComparisons[op - 0x0c];
    const operator = negated ?? comparisons[op - 0x13];
    if (operator) this.source.binary(operator);
    const test = this.source.pop().text;
    const opposite = `!(${test})`;
    return negated !== undefined || op === 0x12
      ? { taken: opposite, fallthrough: test }
      : { taken: test, fallthrough: opposite };
  }

  #joinMatches(op: number, start: number, end: number) {
    const source = this.source;
    const terms = [this.#condition(op - 1).taken];
    this.#requireEmpty();
    let index = this.#arms.length;
    while (
      index > (this.#switch?.guardDepth ?? 0) &&
      this.#arms[index - 1]?.end === start
    ) {
      const arm = this.#arms[--index]!;
      if (
        !arm.match ||
        arm.first ||
        arm.depth !== 0 ||
        arm.mark !== source.statements.length
      )
        throw new ScriptStop("unsupported", source.offset);
      terms.push(arm.match);
    }
    const outer = this.#arms[index - 1];
    if (outer && end > outer.end)
      throw new ScriptStop("unsupported", source.offset);
    const first = this.#arms[index]!;
    first.condition = `(${terms.reverse().join(" || ")})`;
    source.charge(first.condition);
    delete first.match;
    first.shared = true;
    first.body = start;
    first.end = end;
    this.#arms.length = index + 1;
  }

  #recordBreak(loop: JumpToTest, target: number) {
    if (loop.exit !== undefined && loop.exit !== target)
      throw new ScriptStop("unsupported", this.source.offset);
    loop.exit = target;
  }

  branch(op: number, input: AbcCursor, locals: Avm2Locals, maxStack: number) {
    const source = this.source;
    const target = branchTarget(input);
    const parent = this.#arm();
    const end = input.reader.bytes.length;
    if (target < 0 || target > end || (target === end && !this.allowEnd))
      throw new ScriptStop("malformed", source.offset);
    if (this.#comparison) {
      if (op !== 0x10) throw new ScriptStop("unsupported", source.offset);
      if (this.#comparison.jump(input, target)) this.#comparison = undefined;
      return;
    }
    const loop = this.#switch ? undefined : this.#loop;
    const boundary = Math.min(
      parent?.end ?? end,
      loop?.test ?? end,
      this.#switch?.armEnd ?? end,
    );
    if (
      op === 0x10 &&
      loop?.body === undefined &&
      target < boundary &&
      target > input.offset &&
      input.reader.u8(input.offset) === 0x09
    ) {
      if (this.#switch && this.#guardJoin)
        throw new ScriptStop("unsupported", this.#guardJoin.jump);
      this.#requireEmpty();
      if (!this.#switch && !parent && !this.#guardJoin) {
        this.#comparison = ComparisonSwitch.read(input, target, boundary, {
          locals,
          pools: this.pools,
          maxStack,
        });
        if (this.#comparison) return;
      }
      if (this.#loops.length >= 32)
        throw new ScriptStop("limited", source.offset);
      this.#loops.push({
        enclosing: this.#switch,
        depth: this.#arms.length,
        label: input.offset,
        test: target,
        testOp: target,
        end: boundary,
        mark: source.statements.length,
      });
      this.#switch = undefined;
      return;
    }
    if (this.#switch) {
      const enclosing = this.#loop;
      if (
        op === 0x10 &&
        enclosing &&
        target >= enclosing.test &&
        !this.#guardJoin
      ) {
        const exits = target > enclosing.test;
        if (exits) {
          if (
            target > enclosing.end ||
            (enclosing.exit !== undefined && enclosing.exit !== target)
          )
            throw new ScriptStop("unsupported", source.offset);
          enclosing.exit = target;
          enclosing.named = true;
        }
        const statement = exits ? `break loop${enclosing.label};` : "continue;";
        if (
          parent &&
          !parent.depth &&
          !source.stack.length &&
          (parent.end === input.offset ||
            skipsAlternateJump(input, parent, this.pools.strings))
        )
          return source.emit(statement);
        if (!parent && this.#switch.jumpFromCase(input, target, statement))
          return;
        if (exits) throw new ScriptStop("unsupported", source.offset);
      }
      if (op === 0x10 && !parent) {
        if (this.#guardJoin)
          throw new ScriptStop("unsupported", this.#guardJoin.jump);
        this.#switch = this.#switch.breakTo(input, target);
        return;
      }
      this.#switch.checkBranch(
        input,
        target,
        parent || this.#guardJoin ? undefined : this.#arms.at(-1)?.end,
      );
    }
    if (loop?.body !== undefined) {
      if (input.offset > loop.end) throw new ScriptStop("malformed", loop.end);
      if (target === loop.label) {
        if (
          op === 0x10 ||
          this.#arms.length !== loop.depth ||
          (loop.exit !== undefined && loop.exit !== input.offset)
        )
          throw new ScriptStop("unsupported", source.offset);
        const { taken } = this.#condition(op);
        this.#requireEmpty();
        if (source.statements.length > loop.mark) {
          const body = block(source.statements.splice(loop.mark).join("\n"));
          source.emit(`do ${body} while (${taken});`);
        } else {
          const prefix = loop.named ? `loop${loop.label}: ` : "";
          source.emit(`${prefix}while (${taken}) ${loop.body}`);
        }
        this.#loops.pop();
        this.#switch = loop.enclosing;
        this.#label = undefined;
        return;
      }
      if (
        op === 0x10 &&
        this.#arms.length > loop.depth &&
        parent &&
        !parent.depth &&
        !source.stack.length &&
        (parent.end === input.offset ||
          (parent.end === input.offset + 4 &&
            input.reader.bytes[input.offset] === 0x10)) &&
        exitsBottomTest(input, target, loop)
      ) {
        this.#recordBreak(loop, target);
        return source.emit("break;");
      }
      if (target <= input.offset || target >= loop.end)
        throw new ScriptStop("unsupported", source.offset);
    } else if (loop) {
      if (op !== 0x10 && target > loop.test && target <= loop.end) {
        const { taken } = this.#condition(op);
        this.#requireEmpty();
        this.#recordBreak(loop, target);
        return source.emit(`if (${taken}) ${block("break;")}`);
      }
      if (
        op === 0x10 &&
        this.#arms.length > loop.depth &&
        parent &&
        !parent.depth &&
        !source.stack.length
      ) {
        const outer =
          this.#arms.length > loop.depth + 1 ? this.#arm(2) : undefined;
        const join =
          outer?.first?.kind === "statements" ? outer.end : undefined;
        if (
          target === input.offset &&
          target === join &&
          target === parent.end &&
          !parent.first
        )
          return;
        if (target >= loop.test && target <= loop.end) {
          input.skipDebug(this.pools.strings, parent.end);
          if (
            parent.end === input.offset ||
            skipsSibling(input, parent, join)
          ) {
            if (target === loop.test) return source.emit("continue;");
            this.#recordBreak(loop, target);
            return source.emit("break;");
          }
        }
      }
      if (target <= input.offset || target > loop.test)
        throw new ScriptStop("unsupported", source.offset);
    }
    if (op === 0x10) {
      if (!parent || parent.end !== input.offset || parent.first !== undefined)
        throw new ScriptStop("unsupported", source.offset);
      if (parent.shared && target === input.offset) {
        this.#requireEmpty();
        return;
      }
      if (target === parent.start || target === parent.label) {
        this.#requireEmpty();
        if (target <= this.#lastKill)
          throw new ScriptStop("unsupported", this.#lastKill);
        parent.loop = true;
        return;
      }
      const outer = this.#arm(2);
      if (target <= input.offset || (outer && target > outer.end))
        throw new ScriptStop("unsupported", source.offset);
      parent.first =
        source.stack.length || parent.depth
          ? { kind: "value", text: this.#value(parent) }
          : {
              kind: "statements",
              text: block(source.statements.splice(parent.mark).join("\n")),
            };
      parent.end = target;
      return;
    }
    if (target <= input.offset)
      throw new ScriptStop("unsupported", source.offset);
    if (this.#arms.length >= 32) throw new ScriptStop("limited", source.offset);
    if (parent && target > parent.end) {
      if (parent.end === input.offset && (op === 0x14 || op === 0x1a))
        return this.#joinMatches(op, input.offset, target);
      throw new ScriptStop("unsupported", source.offset);
    }
    const { taken, fallthrough } = this.#condition(op);
    const prior = source.stack.at(-1)?.text;
    const fallback =
      (prior === "true" || prior === "false") &&
      input.reader.u8(input.offset) === 0x29;
    if (fallback) {
      source.pop();
      input.offset++;
    }
    this.#arms.push({
      ...(fallback ? { first: { kind: "default" as const, text: prior } } : {}),
      body: input.offset,
      start: this.#testStart,
      testMark: this.#testMark,
      label: this.#label === this.#testStart - 1 ? this.#label : undefined,
      end: target,
      condition: fallthrough,
      ...(op === 0x13 || op === 0x19 ? { match: taken } : {}),
      depth: source.stack.length,
      saved: source.stack.at(-1),
      mark: source.statements.length,
    });
  }
}

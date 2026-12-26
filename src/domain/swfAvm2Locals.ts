import type { AbcCursor } from "./swfAbcCursor.js";
import {
  conversions,
  stackUpdates,
  type NumericUpdate,
} from "./swfAvm2Conversions.js";
import {
  ScriptStop,
  scriptIdentifier,
  type ScriptExpressions,
  type ScriptValue,
} from "./swfScriptExpressions.js";

export interface LocalLimits {
  guarded?: { start: number; outer?: Avm2Locals; binding?: string };
  parameterSlots?: number;
  initialized?: ReadonlySet<number>;
  caught?: { index: number; typed: boolean };
  locals: number;
  parameterNames?: readonly (string | null)[];
}

const reservedGlobals = new Set(["undefined", "NaN", "Infinity"]);

const conversion = (input: AbcCursor) =>
  conversions.get(input.reader.bytes[input.offset]!);

export const storesLocal = (opcode: number | undefined) =>
  opcode === 0x63 || opcode === 0xd5 || opcode === 0xd6 || opcode === 0xd7;

export class Avm2Locals {
  readonly #inlineWrites = new Set<string>();
  readonly #names = new Map<number, string>([[0, "this"]]);
  readonly #loopLocals: { index: number; end: number }[] = [];
  readonly #bindings = new Set<string>();
  readonly #references = new Set<string>();
  #savedRegister: number | undefined;
  #initializer: { receiver: string; index: number; end: number } | undefined;
  #hidden: number | undefined;

  constructor(
    readonly source: ScriptExpressions,
    readonly limits: LocalLimits,
    readonly activationFrame?: number,
  ) {
    const parameters = limits.parameterNames ?? [];
    if (parameters.length >= limits.locals)
      throw new ScriptStop("malformed", 0);
    parameters.forEach((name, i) => {
      const label = scriptIdentifier(name ?? `arg${i + 1}`, 0);
      if (reservedGlobals.has(label) || this.#bindings.has(label))
        throw new ScriptStop("unsupported", 0);
      this.#names.set(i + 1, label);
      this.#bindings.add(label);
    });
    for (const index of limits.initialized ?? []) {
      const name = "local" + index;
      this.#reserve(name);
      this.#names.set(index, name);
    }
    const binding = limits.guarded?.binding;
    if (binding) {
      if (reservedGlobals.has(binding)) throw new ScriptStop("unsupported", 0);
      this.#reserve(binding);
    }
    if (limits.caught !== undefined) {
      const name = "caught" + limits.caught.index;
      this.#reserve(name);
      this.#names.set(limits.caught.index, name);
    }
  }

  get stackDepth() {
    return this.source.stack.length + (this.#initializer ? 1 : 0);
  }

  beginInstruction(op: number) {
    while (
      this.#loopLocals.length &&
      this.#loopLocals.at(-1)!.end <= this.source.offset
    )
      this.#names.delete(this.#loopLocals.pop()!.index);
    if (
      this.#initializer &&
      (this.source.offset >= this.#initializer.end ||
        op === 0x03 ||
        op === 0x47 ||
        op === 0x48)
    )
      throw new ScriptStop("unsupported", this.source.offset);
    if (this.#inlineWrites.size && !this.source.stack.length)
      this.#inlineWrites.clear();
  }

  lexical(text: string, offset = this.source.offset) {
    const root = text.split(".", 1)[0]!;
    if (this.#bindings.has(root)) throw new ScriptStop("unsupported", offset);
    this.limits.guarded?.outer?.lexical(text, offset);
    this.#references.add(root);
    return text;
  }

  scopeExpression(scope: NonNullable<ScriptValue["scope"]>) {
    const operation = scope.strict ? "findpropstrict" : "findproperty";
    return `${this.lexical("AVM2")}.${operation}(${scope.id})`;
  }

  hideCatch(index: number) {
    if (this.#hidden !== undefined || this.#lookup(index) !== undefined)
      throw new ScriptStop("unsupported", this.source.offset);
    this.#hidden = index;
  }

  initializedRegisters() {
    const count = this.limits.parameterNames?.length ?? 0;
    return new Set([...this.#names.keys()].filter((index) => index > count));
  }

  #lookup(index: number) {
    if (index === this.activationFrame || index === this.#hidden)
      throw new ScriptStop("unsupported", this.source.offset);
    if (index >= this.limits.locals)
      throw new ScriptStop("malformed", this.source.offset);
    return this.#names.get(index);
  }

  scopeSlot(input: AbcCursor) {
    const binding = this.limits.guarded?.binding;
    const count = this.limits.parameterSlots ?? 0;
    if (binding || count) {
      const scope = input.byte();
      if (input.byte() === 0x6c) {
        const slot = input.uint();
        if (scope === 2 && slot === 1 && binding) return binding;
        if (scope === 1 && slot > 0 && slot <= count) return this.read(slot);
      }
    }
    throw new ScriptStop("unsupported", this.source.offset);
  }

  read(index: number) {
    const name = this.#lookup(index);
    if (name === undefined)
      throw new ScriptStop("unsupported", this.source.offset);
    return name;
  }

  #reserve(name: string, offset = this.source.offset) {
    if (this.#bindings.has(name) || this.#references.has(name))
      throw new ScriptStop("unsupported", offset);
    this.#bindings.add(name);
  }

  #declare(name: string, expression: string) {
    if (this.limits.guarded) {
      const { outer } = this.limits.guarded;
      if (!outer) throw new ScriptStop("unsupported", this.source.offset);
      outer.#reserve(name, this.source.offset);
    }
    this.#reserve(name);
    this.source.emit(`var ${name} = ${expression};`);
  }

  get #methodOffset() {
    return (this.limits.guarded?.start ?? 0) + this.source.offset;
  }

  #captureReceiver(text: string) {
    const receiver = `receiver${this.#methodOffset}`;
    this.#declare(receiver, text);
    return receiver;
  }

  checkCatchWrite(index: number) {
    const { caught, parameterSlots = 0 } = this.limits;
    if (
      (caught?.typed && caught.index === index) ||
      (index > 0 && index <= parameterSlots)
    )
      throw new ScriptStop("unsupported", this.source.offset);
  }

  kill(index: number, conditional: boolean) {
    const name = this.#lookup(index);
    if (
      name === undefined ||
      conditional ||
      this.limits.guarded ||
      this.limits.caught ||
      index <= (this.limits.parameterNames?.length ?? 0)
    )
      throw new ScriptStop("unsupported", this.source.offset);
    this.#names.delete(index);
  }

  finishInitializer(op: number, offset: number, guardEnd: number | undefined) {
    const pending = this.#initializer;
    if (!pending || pending.end !== offset) return;
    const { stack } = this.source;
    if (
      op !== 0x68 ||
      guardEnd !== offset ||
      stack.length !== 1 ||
      stack[0]?.known !== "local" ||
      stack[0].text !== this.read(pending.index)
    )
      throw new ScriptStop("unsupported", this.source.offset);
    stack.unshift({ text: pending.receiver, known: "local" });
    this.#initializer = undefined;
  }

  assign(
    index: number,
    conditional: boolean,
    guardEnd?: number,
    loopBodyEnd?: number,
  ) {
    const existing = this.#lookup(index);
    const value = this.source.pop();
    if (index === 0) throw new ScriptStop("unsupported", this.source.offset);
    this.checkCatchWrite(index);
    if (existing !== undefined) {
      const { stack } = this.source;
      if (
        guardEnd !== undefined &&
        !this.#initializer &&
        !this.limits.guarded &&
        stack.length === 1 &&
        stack[0]?.known === "lexical"
      ) {
        const receiver = this.#captureReceiver(this.source.pop().text);
        this.#initializer = { receiver, index, end: guardEnd };
      }
      this.source.emit(`${existing} = ${value.text};`);
      return;
    }
    const name = `local${index}`;
    if ((conditional && loopBodyEnd === undefined) || this.limits.guarded)
      throw new ScriptStop("unsupported", this.source.offset);
    this.#declare(name, value.text);
    this.#names.set(index, name);
    if (loopBodyEnd !== undefined)
      this.#loopLocals.push({ index, end: loopBodyEnd });
  }

  swap(conditional: boolean, next: number | undefined) {
    const { stack, offset } = this.source;
    const left = stack.at(-2);
    const right = stack.at(-1);
    if (!left || !right) throw new ScriptStop("malformed", offset);
    if (
      left.namespace ||
      right.namespace ||
      left.literal !== undefined ||
      right.literal !== undefined ||
      (left.known === "local" && right.known === "local")
    ) {
      stack[stack.length - 2] = right;
      stack[stack.length - 1] = left;
      return;
    }
    if (
      conditional ||
      stack.length !== 2 ||
      left.scope ||
      (right.scope && (!right.text || (next !== 0x61 && next !== 0x68)))
    )
      throw new ScriptStop("unsupported", offset);
    const first = `operand${this.#methodOffset}_0`;
    stack.length = 0;
    this.#declare(first, left.text);
    if (right.scope) stack.push(right);
    else {
      const second = `operand${this.#methodOffset}_1`;
      this.#declare(second, right.text);
      this.source.push(second, "local");
    }
    this.source.push(first, "local");
  }

  duplicateReceiver() {
    const receiver = this.#captureReceiver(this.source.pop().text);
    this.source.push(receiver, "local");
    this.source.push(receiver, "local");
  }

  #register(input: AbcCursor, access: "read" | "write") {
    const op = input.byte();
    if (op === (access === "read" ? 0x62 : 0x63)) return input.uint();
    const start = access === "read" ? 0xd0 : 0xd4;
    if (op < start || op > start + 3)
      throw new ScriptStop("unsupported", this.source.offset);
    return op - start;
  }

  #transfer(input: AbcCursor, index: number) {
    if (this.#register(input, "read") !== index)
      throw new ScriptStop("unsupported", this.source.offset);
    const converted = conversion(input);
    if (converted !== undefined) input.byte();
    if (input.byte() !== 0x2a || this.#register(input, "write") !== index)
      throw new ScriptStop("unsupported", this.source.offset);
    const store = input.reader.bytes[input.offset];
    if (store !== 0x61 && store !== 0x68)
      throw new ScriptStop("unsupported", this.source.offset);
    if (converted !== undefined) {
      this.source.push(`${this.lexical(converted)}(${this.read(index)})`);
      this.assign(index, false);
    }
  }

  emitPropertyWrite(
    statement: string,
    input: AbcCursor,
    readSavedUse: () => void,
  ) {
    const index = this.#savedRegister;
    this.#savedRegister = undefined;
    const source = this.source;
    if (index === undefined || !source.stack.length)
      return source.emit(statement);
    const pending = source.stack.splice(0);
    if (this.#register(input, "read") !== index)
      throw new ScriptStop("unsupported", source.offset);
    source.emit(statement);
    for (const item of pending) source.stack.push(item);
    source.push(this.read(index), "local");
    if (pending[0]!.literal !== undefined) {
      if (pending.length % 2 === 0) return readSavedUse();
      const next = input.reader.bytes[input.offset];
      if (next === 0x55 || next === 0x2c) return;
    }
    if (pending.length !== 1)
      throw new ScriptStop("unsupported", source.offset);
    readSavedUse();
  }

  #captureFields(held: ScriptValue[]) {
    for (let i = 0; i < held.length - 1; i += 2) {
      if (held[i]!.literal === undefined)
        throw new ScriptStop("unsupported", this.source.offset);
      if (i + 2 === held.length) break;
      const value = held[i + 1]!;
      if (value.scope || value.namespace)
        throw new ScriptStop("unsupported", this.source.offset);
      const name = `field${this.#methodOffset}_${i / 2}`;
      this.#declare(name, value.text);
      held[i + 1] = { text: name, known: "local" };
    }
  }

  updatedValue(value: string, { numeric, delta }: NumericUpdate) {
    return numeric === "int"
      ? `int(int(${value}) ${delta} 1)`
      : `(${this.lexical("Number")}(${value}) ${delta} 1)`;
  }

  #saveOperand(value: ScriptValue, index: number): ScriptValue {
    if (value.scope || value.namespace)
      throw new ScriptStop("unsupported", this.source.offset);
    const name = `operand${this.#methodOffset}_${index}`;
    this.#declare(name, value.text);
    return { text: name, known: "local" };
  }

  #assignCopy(
    value: ScriptValue,
    index: number,
    conditional: boolean,
    converted: string | undefined,
    update: NumericUpdate | undefined,
  ) {
    const source = this.source;
    let saved: string | undefined;
    if (converted !== undefined || update) {
      saved = `saved${this.#methodOffset}`;
      this.#declare(saved, value.text);
      const copy = update ? this.updatedValue(saved, update) : saved;
      source.push(
        converted === undefined ? copy : `${this.lexical(converted)}(${copy})`,
      );
    } else source.stack.push(value);
    this.assign(index, conditional);
    return saved ?? this.read(index);
  }

  duplicateForStore(
    input: AbcCursor,
    writeProperty: (op: number) => void,
    conditional: boolean,
  ) {
    const source = this.source;
    const value = source.pop();
    const prefix = source.stack;
    const bytes = input.reader.bytes;
    const update = stackUpdates.get(bytes[input.offset]!);
    if (update) input.byte();
    const converted = conversion(input);
    const identity = bytes[input.offset] === 0x82;
    if (converted !== undefined || identity) input.byte();
    const index = this.#register(input, "write");
    const existing = this.#lookup(index);
    const next = bytes[input.offset];
    if (
      (next === 0x41 && prefix.length >= 2) ||
      (next === 0x42 && prefix.length >= 1)
    ) {
      if (conditional || existing === undefined)
        throw new ScriptStop("unsupported", source.offset);
      const held = prefix
        .splice(0)
        .map((operand, i) => this.#saveOperand(operand, i));
      const result = this.#assignCopy(value, index, false, converted, update);
      for (const operand of held) prefix.push(operand);
      source.push(result, "local");
      return;
    }
    if (prefix.length && (update || identity))
      throw new ScriptStop("unsupported", source.offset);
    const scoped = prefix.every((item) => item.scope !== undefined);
    const chained = scoped && prefix.length === 2;
    const storeTarget = prefix.at(-1);
    const retainsValue =
      (storeTarget?.scope !== undefined || storeTarget?.known === "local") &&
      ((prefix.length === 2 && !prefix[0]!.scope && !prefix[0]!.namespace) ||
        prefix[0]?.literal !== undefined);
    if (
      !retainsValue &&
      (prefix.length > 2 ||
        (!scoped && prefix.some((item) => item.known !== "local")))
    )
      throw new ScriptStop("unsupported", source.offset);
    if (conditional || (prefix.length && existing !== undefined)) {
      if (
        existing === undefined ||
        index <= (this.limits.parameterNames?.length ?? 0) ||
        index === this.limits.caught?.index ||
        !scoped ||
        prefix.length !== 1 ||
        converted !== undefined ||
        (next !== 0x61 && next !== 0x68)
      )
        throw new ScriptStop("unsupported", source.offset);
    }
    const store =
      next !== undefined && stackUpdates.has(next)
        ? bytes[input.offset + 1]
        : next;
    const temporary =
      !prefix.length &&
      existing === undefined &&
      converted === undefined &&
      !update &&
      (next === 0x66 || next === 0x82);
    if (
      prefix.length
        ? store !== 0x61 && store !== 0x68
        : next !== 0x48 && !temporary
    )
      throw new ScriptStop("unsupported", source.offset);

    if (chained && (converted !== undefined || next !== store))
      throw new ScriptStop("unsupported", source.offset);
    const held = prefix.splice(0);
    if (retainsValue) {
      this.#savedRegister = index;
      if (held[0]!.literal !== undefined) this.#captureFields(held);
      else if (held[0]!.known !== "local")
        held[0] = {
          text: this.#captureReceiver(held[0]!.text),
          known: "local",
        };
    }
    for (const [i, item] of held.entries()) {
      if (item.known === "local" && this.#inlineWrites.has(item.text)) {
        held[i] = this.#saveOperand(item, i);
        continue;
      }
      const scope = item.scope;
      if (!scope) continue;
      const target = "target" + source.offset + (chained ? "_" + i : "");
      this.#declare(target, item.text || this.scopeExpression(scope));
      held[i] = { text: target, scope };
    }
    const result = this.#assignCopy(
      value,
      index,
      conditional,
      converted,
      update,
    );
    if (chained) {
      source.stack.push(held.pop()!);
      source.push(this.read(index), "local");
      writeProperty(input.byte());
      this.#transfer(input, index);
    }
    for (const item of held) source.stack.push(item);
    source.push(result, "local");
  }

  updateNumeric(
    index: number,
    delta: "+" | "-",
    numeric: "int" | "Number",
    input: AbcCursor,
    readIndex: () => void,
    startsLoopTest: boolean,
  ) {
    this.checkCatchWrite(index);
    const name = this.read(index);
    const source = this.source;
    if (index === 0) throw new ScriptStop("unsupported", source.offset);
    const assignment = `${name} = ${this.updatedValue(name, { numeric, delta })}`;
    let saved: string | undefined;
    let receiver: string | undefined;
    let left: string | undefined;
    if (source.stack.length || startsLoopTest) {
      const code = input.reader.bytes;
      const reload = code[input.offset];
      if (
        reload === 0x62 ||
        (reload !== undefined && reload >= 0xd0 && reload <= 0xd3)
      ) {
        if (this.#register(input, "read") !== index)
          throw new ScriptStop("unsupported", source.offset);
        this.#inlineWrites.add(name);
        source.push(`(${assignment})`);
        return;
      }
      const next =
        conversion(input) === numeric ? code[input.offset + 1] : reload;
      if (!source.stack.length || source.pop().text !== name)
        throw new ScriptStop("unsupported", source.offset);
      if (source.stack.length === 1 && code[input.offset] === 0x66) {
        receiver = this.#captureReceiver(source.pop().text);
      } else if (
        source.stack.length === 1 &&
        reload !== undefined &&
        ((reload >= 0x0c && reload <= 0x0f) ||
          (reload >= 0x13 && reload <= 0x1a))
      ) {
        left = `left${this.#methodOffset}`;
        this.#declare(left, source.pop().text);
      } else if (source.stack.length || !(next === 0x48 || storesLocal(next)))
        throw new ScriptStop("unsupported", source.offset);
      saved = `saved${this.#methodOffset}`;
      this.#declare(saved, name);
    }
    source.emit(`${assignment};`);
    if (left) source.push(left, "local");
    if (receiver) source.push(receiver, "local");
    if (saved) source.push(saved);
    if (receiver) readIndex();
  }
}

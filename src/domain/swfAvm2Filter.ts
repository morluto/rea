import type { AbcPools } from "./swfAbc.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { block, type Avm2Branches } from "./swfAvm2Branches.js";
import { storesLocal, type Avm2Locals } from "./swfAvm2Locals.js";
import { attributeLabel } from "./swfAvm2Values.js";
import { ScriptStop } from "./swfScriptExpressions.js";

const predicateOperand = (op: number) =>
  op === 0x20 ||
  op === 0x21 ||
  (op >= 0x24 && op <= 0x28) ||
  (op >= 0x2c && op <= 0x2f) ||
  op === 0x96 ||
  (op >= 0xab && op <= 0xb0) ||
  op === 0xef ||
  op === 0xf0 ||
  op === 0xf1;

export class Avm2FilterScope {
  #phase: "predicate" | "skipped-write" | "pop-scope" = "predicate";

  private constructor(
    readonly end: number,
    readonly row: string,
    readonly locals: Avm2Locals,
  ) {}

  static open(
    input: AbcCursor,
    locals: Avm2Locals,
    end: number | undefined,
    room: boolean,
  ) {
    const source = locals.source;
    const op = input.reader.bytes[input.offset];
    if (
      end === undefined ||
      source.stack.length !== 1 ||
      op === undefined ||
      !storesLocal(op)
    )
      return;
    const probe = new AbcCursor(input.reader);
    probe.offset = input.offset + 1;
    const index = op === 0x63 ? probe.uint() : op - 0xd4;
    if (input.reader.bytes[probe.offset] !== 0x1c) return;
    if (!room) throw new ScriptStop("malformed", probe.offset);
    if (probe.offset + 1 >= end || input.reader.bytes[end - 1] !== 0x1d)
      throw new ScriptStop("unsupported", source.offset);
    locals.assign(index, true, undefined, end);
    const row = locals.read(index);
    source.emit(`${locals.lexical("AVM2")}.pushwith(${row});`);
    input.offset = probe.offset + 1;
    return new Avm2FilterScope(end, row, locals);
  }

  read(
    op: number,
    input: AbcCursor,
    pools: AbcPools,
    branches: Avm2Branches,
  ): boolean {
    const { source } = this.locals;
    if (this.#phase === "pop-scope") {
      if (
        op !== 0x1d ||
        input.offset !== this.end ||
        branches.loopBodyEnd !== this.end
      )
        return this.#decline();
      source.emit("AVM2.popscope();");
      return true;
    }
    if (input.offset >= this.end) return this.#decline();
    if (op === 0x61 || (op === 0x60 && this.#phase === "predicate")) {
      const id = input.uint();
      if (!id || pools.names[id] === undefined)
        throw new ScriptStop("malformed", source.offset);
      if (op === 0x60) this.#lookup(pools, id);
      else this.#write(pools, id, input.offset);
      return true;
    }
    if (op === 0x62 || (op >= 0xd0 && op <= 0xd3)) return false;
    if (this.#phase === "skipped-write") return this.#decline();
    if (op >= 0x0c && op <= 0x1a) return this.#branch(op, input);
    if (predicateOperand(op)) return false;
    return this.#decline();
  }

  #decline(): never {
    throw new ScriptStop("unsupported", this.locals.source.offset);
  }

  #branch(op: number, input: AbcCursor) {
    const probe = new AbcCursor(input.reader);
    probe.offset = input.offset;
    if (probe.branchTarget() !== this.end - 1) return this.#decline();
    if (op !== 0x10) return false;
    if (this.locals.stackDepth) return this.#decline();
    input.offset = probe.offset;
    this.#phase = "skipped-write";
    return true;
  }

  #lookup(pools: AbcPools, id: number) {
    const { source } = this.locals;
    const attribute = pools.attributeNames?.get(id);
    if (attribute !== undefined)
      return source.push(
        `AVM2.getlex(${attributeLabel(source, id, attribute)})`,
      );
    const key = pools.lookupKeys?.get(id);
    if (typeof key !== "string") return this.#decline();
    source.push(`AVM2.getlex(${id}, ${source.string(key).text})`);
  }

  #write(pools: AbcPools, id: number, offset: number) {
    if (
      pools.lateMultinames?.get(id) !== "multinameL" ||
      offset !== this.end - 1
    )
      return this.#decline();
    const { source } = this.locals;
    const value = source.pop();
    const index = source.pop();
    const list = source.pop();
    if (
      value.known !== "local" ||
      value.text !== this.row ||
      index.known !== "local" ||
      list.known !== "local"
    )
      return this.#decline();
    const write = `AVM2.setproperty(${list.text}, AVM2.multinameL(${id}, ${index.text}), ${value.text});`;
    source.emit(
      this.#phase === "skipped-write" ? `if (false) ${block(write)}` : write,
    );
    this.#phase = "pop-scope";
  }
}

import {
  attributeLabel,
  coerce,
  doubleLiteral,
  integerOperations,
  integerLiteral,
  isIntegerPush,
  lookupLabel,
  namedDescendants,
  numberOperations,
  operationCall,
} from "./swfAvm2Values.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
import {
  guardedBlock,
  type Region,
  type SegmentResult,
} from "./swfAvm2Catch.js";
import type { Budget } from "./budget.js";
import type { AbcPools } from "./swfAbc.js";
import { Avm2Branches } from "./swfAvm2Branches.js";
import { Avm2FilterScope } from "./swfAvm2Filter.js";
import { conversions, stackUpdates } from "./swfAvm2Conversions.js";
import { Avm2Locals, storesLocal, type LocalLimits } from "./swfAvm2Locals.js";
import { classDeclaration, type ClassExport } from "./swfAbcDeclarations.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { capturedFunction, type Captures } from "./swfAvm2Captures.js";
import {
  readScript,
  ScriptExpressions,
  ScriptStop,
  scriptIdentifier,
} from "./swfScriptExpressions.js";

const binary = new Map<number, string>([
  ...numberOperations,
  [0xa5, "<<"],
  [0xa6, ">>"],
  [0xa7, ">>>"],
  [0xa8, "&"],
  [0xa9, "|"],
  [0xaa, "^"],
  [0xab, "=="],
  [0xac, "==="],
  [0xad, "<"],
  [0xae, "<="],
  [0xaf, ">"],
  [0xb0, ">="],
  [0xb1, "instanceof"],
  [0xb4, "in"],
]);

const binaryInstructions = new Map<number, string>([
  [0x1e, "nextname"],
  [0x1f, "hasnext"],
  [0x23, "nextvalue"],
  ...integerOperations,
]);

const unary = new Map<number, string>([
  [0x90, "-"],
  [0x95, "typeof "],
  [0x96, "!"],
  [0x97, "~"],
]);

const constants = new Map<number, string>([
  [0x20, "null"],
  [0x21, "undefined"],
  [0x26, "true"],
  [0x27, "false"],
  [0x28, "NaN"],
]);

const collection = (
  source: ScriptExpressions,
  count: number,
  object: boolean,
) => {
  if (count * (object ? 2 : 1) > source.stack.length)
    throw new ScriptStop("malformed", source.offset);
  const entries: string[] = [];
  const keys = new Set<string>();
  for (let i = 0; i < count; i++) {
    const value = source.pop().text;
    if (!object) {
      entries.push(value);
      continue;
    }
    const key = source.pop();
    if (
      key.literal === undefined ||
      key.literal === "__proto__" ||
      keys.has(key.literal)
    )
      throw new ScriptStop("unsupported", source.offset);
    keys.add(key.literal);
    entries.push(`${key.text}: ${value}`);
  }
  const list = entries.reverse().join(", ");
  if (object) return count ? `{ ${list} }` : "{}";
  return `[${list}]`;
};

interface MethodLimits extends LocalLimits {
  handler?: Region;
  setsDxns?: boolean;
  captures?: Captures;
  scopeAccess?: () => void;
  catchClosure?: (method: number, offset: number) => void;
  maxStack: number;
  scopeLimit: number;
  initialScope?: number;
  methodCount?: number;
  classExport?: ClassExport | null;
}

export const inferAvm2 = (
  body: Buffer,
  pools: AbcPools,
  budget: Budget,
  limits: MethodLimits,
): SwfScriptSource => {
  const result = translateAvm2(body, pools, budget, limits);
  return "status" in result
    ? result
    : { status: "inferred", source: result.source };
};

const terminated = (source: string) => ({ source, fallsThrough: false });

const translateAvm2 = (
  body: Buffer,
  pools: AbcPools,
  budget: Budget,
  limits: MethodLimits & { allowFallthrough?: boolean },
): SegmentResult =>
  readScript(body, budget, (reader) => {
    const input = new AbcCursor(reader);
    const handler = limits.handler;
    let pendingCatch =
      handler &&
      guardedBlock(
        input,
        new ScriptExpressions(budget),
        handler,
        limits,
        pools.strings,
        (code, { initialized, caught, end, outer, binding }) =>
          translateAvm2(code, pools, budget, {
            maxStack: limits.maxStack,
            locals: limits.locals,
            scopeLimit: 0,
            initialScope:
              (limits.initialScope ?? 0) + (handler.start === 0 ? 0 : 2),
            ...(limits.methodCount !== undefined
              ? { methodCount: limits.methodCount }
              : {}),
            parameterNames: limits.parameterNames ?? [],
            ...(limits.parameterSlots
              ? { parameterSlots: limits.parameterSlots }
              : {}),
            guarded: {
              start: input.offset,
              ...(outer ? { outer } : {}),
              ...(binding ? { binding } : {}),
            },
            setsDxns: !!limits.setsDxns,
            allowFallthrough: end === "may-continue",
            initialized,
            ...(caught !== undefined
              ? { caught: { index: caught, typed: handler.type !== undefined } }
              : {}),
            catchClosure: (method: number, offset: number) => {
              if (!limits.catchClosure)
                throw new ScriptStop("unsupported", offset);
              limits.catchClosure(method, input.offset + offset);
            },
          }),
      );
    if (typeof pendingCatch === "string") return terminated(pendingCatch);
    const source = new ScriptExpressions(budget);
    const branches = new Avm2Branches(source, pools, !!limits.allowFallthrough);
    let scopes = handler ? 2 : 0;
    let filter: Avm2FilterScope | undefined;
    const fail = (status: "malformed" | "unsupported"): never => {
      throw new ScriptStop(status, source.offset);
    };
    const locals = new Avm2Locals(source, limits, pendingCatch?.frame);
    const lexical = (text: string) => locals.lexical(text);
    if (limits.captures) {
      limits.scopeAccess?.();
      return terminated(
        capturedFunction(input, locals, limits.captures, limits, pools),
      );
    }
    const declaration =
      limits.classExport &&
      classDeclaration(
        input,
        source,
        limits.classExport,
        limits,
        lexical,
        pools.strings,
      );
    if (declaration) {
      limits.scopeAccess?.();
      scopes = 1;
    }
    const property = (id = input.uint()) => {
      const name = pools.names[id];
      if (!id || name === undefined) return fail("malformed");
      if (name === null) return fail("unsupported");
      source.charge(name);
      const builtin = pools.builtinNames?.get(id);
      if (builtin !== undefined) {
        const text = `${lexical("AS3")}::${scriptIdentifier(builtin, source.offset)}`;
        return { id, text, qualified: false };
      }
      const qualified = pools.qualifiedNames.has(id);
      if (qualified) {
        for (const part of name.split("."))
          scriptIdentifier(part, source.offset);
      } else scriptIdentifier(name, source.offset);
      return { id, text: name, qualified };
    };
    const typeReference = (id = input.uint()) => {
      limits.scopeAccess?.();
      if (id && pools.names[id] === "int") {
        source.charge("int");
        return { id, text: "int", qualified: false };
      }
      return property(id);
    };
    const staticType = () => {
      const id = input.uint();
      const vector = pools.vectorTypes?.get(id);
      if (!vector) return typeReference(id).text;
      if (vector.element !== 0) lexical(typeReference(vector.element).text);
      source.charge(vector.text);
      return vector.text;
    };
    const staticAddress = (id: number) => {
      const keyword = pools.publicKeywords?.get(id);
      return keyword === undefined
        ? property(id)
        : { key: source.string(keyword).text };
    };
    const address = (id = input.uint()) => {
      const runtime = pools.runtimeNames?.get(id);
      if (runtime !== undefined) return { runtime };
      return pools.indexedNames?.has(id) ? null : staticAddress(id);
    };
    const member = (name: ReturnType<typeof address>, allowScope = true) => {
      if (name === null) {
        const key = source.pop();
        return `(${source.pop().text})[${key.text}]`;
      }
      if ("key" in name) return `(${source.pop().text})[${name.key}]`;
      if ("runtime" in name) {
        const key = name.runtime === null ? source.pop() : null;
        const ns = source.stack.pop();
        if (!ns) return fail("malformed");
        if (!ns.namespace) return fail("unsupported");
        const receiver = source.pop().text;
        if (key) {
          if (ns.namespace !== "public") return fail("unsupported");
          return `(${receiver})[${key.text}]`;
        }
        if (name.runtime === null) return fail("unsupported");
        source.charge(name.runtime);
        const label = scriptIdentifier(name.runtime, source.offset);
        const qualifier = ns.namespace === "AS3" ? `${lexical("AS3")}::` : "";
        return `(${receiver}).${qualifier}${label}`;
      }
      const base = source.pop(allowScope);
      if (base.scope?.id === name.id && !base.text) return lexical(name.text);
      if ((base.scope && base.scope.id !== name.id) || name.qualified)
        return fail("unsupported");
      return `(${base.text}).${name.text}`;
    };
    const readIndex = () => {
      if (input.byte() !== 0x66 || address() !== null)
        return fail("unsupported");
      source.push(member(null));
    };
    const args = () => {
      const count = input.uint();
      if (count >= source.stack.length) return fail("malformed");
      const values: string[] = [];
      for (let i = 0; i < count; i++) values.push(source.pop().text);
      return values.reverse().join(", ");
    };
    const access = (
      operation:
        | "getproperty"
        | "getdescendants"
        | "setproperty"
        | "initproperty"
        | "deleteproperty"
        | "callproperty"
        | "callpropvoid"
        | "constructprop",
      id = input.uint(),
    ) => {
      const attribute = pools.attributeNames?.get(id);
      const late = pools.lateMultinames?.get(id);
      if (attribute !== undefined || late !== undefined) {
        if (
          operation !== "getproperty" &&
          operation !== "getdescendants" &&
          operation !== "setproperty" &&
          operation !== "deleteproperty"
        )
          return fail("unsupported");
        const extra =
          operation === "setproperty" ? `, ${source.pop().text}` : "";
        const label =
          attribute !== undefined
            ? attributeLabel(source, id, attribute)
            : `AVM2.${late}(${id}, ${source.pop().text})`;
        const receiver = source.pop().text;
        return `${lexical("AVM2")}.${operation}(${receiver}, ${label}${extra})`;
      }
      if (operation === "getdescendants")
        return namedDescendants(source, pools, lexical("AVM2"), id);
      const key = pools.lookupKeys?.get(id);
      const name =
        key !== undefined
          ? { lookup: key }
          : operation === "constructprop"
            ? staticAddress(id)
            : address(id);
      const write = operation === "setproperty" || operation === "initproperty";
      const read =
        operation === "getproperty" || operation === "deleteproperty";
      const values = write ? source.pop().text : read ? "" : args();
      if (name && "lookup" in name) {
        const base = source.pop(operation !== "deleteproperty");
        if (base.scope && base.scope.id !== id) return fail("unsupported");
        const receiver = base.text;
        const notation = lexical("AVM2");
        const label = lookupLabel(source, notation, id, name.lookup);
        const extra = values ? `, ${values}` : "";
        return `${notation}.${operation}(${receiver}, ${label}${extra})`;
      }
      const target = member(name, operation !== "deleteproperty");
      if (write) return `${target} = ${values}`;
      if (operation === "getproperty") return target;
      if (operation === "deleteproperty") return `delete ${target}`;
      const construct = operation === "constructprop" ? "new " : "";
      return `${construct}${target}(${values})`;
    };
    const readSavedUse = () => {
      const op = input.reader.bytes[input.offset];
      if (op !== 0x46 && op !== 0x4f) return readIndex();
      const call = new AbcCursor(reader);
      call.offset = input.offset + 1;
      const id = call.uint();
      if (
        call.uint() !== 1 ||
        pools.indexedNames?.has(id) ||
        pools.runtimeNames?.has(id)
      )
        return fail("unsupported");
    };
    const writeProperty = (op: number) => {
      const id = input.uint();
      locals.finishInitializer(op, input.offset, branches.singleGuardEnd);
      const statement = access(
        op === 0x68 ? "initproperty" : "setproperty",
        id,
      );
      locals.emitPropertyWrite(statement + ";", input, readSavedUse);
    };
    while (input.offset < body.length) {
      source.offset = input.offset;
      branches.beforeInstruction();
      const op = input.byte();
      locals.beginInstruction(op);
      if (pendingCatch) {
        const step = pendingCatch.consume(op, branches, locals);
        if (step === "resume") pendingCatch = undefined;
        if (step !== "translate") continue;
      }
      if (
        declaration &&
        (op === 0x03 ||
          (op >= 0x0c && op <= 0x1b) ||
          op === 0x30 ||
          op === 0x48 ||
          op === 0x49)
      )
        return fail("unsupported");
      const operator = binary.get(op);
      const operation = binaryInstructions.get(op);
      const prefix = unary.get(op);
      const conversion = conversions.get(op);
      const update = stackUpdates.get(op);
      const value = constants.get(op);
      if (filter?.read(op, input, pools, branches)) {
        if (op === 0x1d) filter = undefined;
      } else if (op >= 0x0c && op <= 0x1a)
        branches.branch(op, input, locals, limits.maxStack);
      else if (value)
        source.push(
          value,
          op === 0x20 ? "null" : op === 0x21 ? "undefined" : undefined,
        );
      else if (isIntegerPush(op))
        source.push(integerLiteral(op, input, pools).value);
      else if (operator) source.binary(operator);
      else if (operation) {
        const right = source.pop().text;
        const left = source.pop().text;
        source.push(operationCall(operation, left, right, lexical));
      } else if (prefix)
        source.push(
          `${prefix}(${source.pop().text})`,
          op === 0x95 ? "string" : undefined,
        );
      else if (update)
        source.push(locals.updatedValue(source.pop().text, update));
      else if (conversion)
        source.push(`${lexical(conversion)}(${source.pop().text})`);
      else
        switch (op) {
          case 0x02:
            break;
          case 0x06:
          case 0x07: {
            if (!limits.setsDxns) return fail("malformed");
            const uri =
              op === 0x06
                ? source.string(input.index(pools.strings, false))
                : source.pop();
            source.emit(`default xml namespace = ${uri.text};`);
            break;
          }
          case 0x08:
            locals.kill(input.uint(), branches.active);
            branches.markKill();
            break;
          case 0x09:
            branches.markLabel();
            break;
          case 0x1b:
            branches.startSwitch(input);
            break;
          case 0x2b:
            locals.swap(branches.active, input.reader.bytes[input.offset]);
            break;
          case 0x2c: {
            const literal = source.string(input.index(pools.strings, false));
            source.stack.push({ ...literal, known: "string" });
            break;
          }
          case 0x2f:
            source.push(doubleLiteral(input, pools));
            break;
          case 0xc4:
            source.push(`int(-int(${source.pop().text}))`);
            break;
          case 0x29: {
            const discarded = source.pop();
            source.emit(
              discarded.known === "call" || discarded.known === "delete"
                ? `${discarded.text};`
                : `void (${discarded.text});`,
            );
            break;
          }
          case 0x2a:
            if (locals.stackDepth >= limits.maxStack) return fail("malformed");
            if (body[input.offset] === 0x66) {
              locals.duplicateReceiver();
              break;
            }
            if (!declaration && !handler && !limits.guarded)
              filter = Avm2FilterScope.open(
                input,
                locals,
                branches.loopBodyEnd,
                scopes < limits.scopeLimit,
              );
            if (filter) limits.scopeAccess?.();
            else
              locals.duplicateForStore(input, writeProperty, branches.active);
            break;
          case 0x32: {
            const object = input.uint();
            const index = input.uint();
            const next = body[input.offset];
            const consumer =
              next !== undefined && conversions.get(next) === "Boolean"
                ? body[input.offset + 1]
                : next;
            if (
              !object ||
              !index ||
              object === index ||
              source.stack.length ||
              (consumer !== 0x11 &&
                consumer !== 0x12 &&
                consumer !== 0x48 &&
                !storesLocal(consumer))
            )
              return fail("unsupported");
            locals.checkCatchWrite(object);
            locals.checkCatchWrite(index);
            source.push(
              `${lexical("AVM2")}.hasnext2(${locals.read(object)}, ${locals.read(index)})`,
            );
            break;
          }
          case 0x30:
            if (branches.active || limits.guarded || handler)
              return fail("unsupported");
            if (++scopes > limits.scopeLimit) return fail("malformed");
            if (source.pop().text !== "this") return fail("unsupported");
            break;
          case 0x31: {
            const ns = input.index(pools.namespaces ?? [null], false);
            if (ns?.builtin) source.stack.push({ text: "", namespace: "AS3" });
            else if (ns?.kind === 22 && ns.name === "")
              source.stack.push({ text: "", namespace: "public" });
            else return fail("unsupported");
            break;
          }
          case 0x40: {
            const method = input.uint();
            if (limits.methodCount === undefined) return fail("unsupported");
            if (method >= limits.methodCount) return fail("malformed");
            if (limits.guarded?.binding || limits.parameterSlots)
              return fail("unsupported");
            limits.scopeAccess?.();
            if (
              handler ||
              limits.guarded?.outer ||
              limits.caught !== undefined ||
              limits.initialized?.size
            ) {
              if (!limits.catchClosure) return fail("unsupported");
              limits.catchClosure(method, source.offset);
            }
            source.push(`${lexical("AVM2")}.newfunction(${method})`);
            break;
          }
          case 0x41: {
            const values = args();
            const receiver = source.pop().text;
            const callee = source.pop().text;
            const extra = values ? `, ${values}` : "";
            source.push(
              `${lexical("AVM2")}.call(${callee}, ${receiver}${extra})`,
            );
            break;
          }
          case 0x42: {
            const values = args();
            source.push(`new (${source.pop().text})(${values})`);
            break;
          }
          case 0x46:
          case 0x4f: {
            const call = access(op === 0x4f ? "callpropvoid" : "callproperty");
            if (op === 0x4f) source.emit(call + ";");
            else source.push(call, "call");
            break;
          }
          case 0x03:
          case 0x47:
          case 0x48:
            if (op === 0x03) source.emit(`throw ${source.pop().text};`);
            else if (op === 0x48) source.emit(`return ${source.pop().text};`);
            else if (branches.active) source.emit("return;");
            else if (limits.allowFallthrough) return fail("unsupported");
            if (branches.active) {
              if (branches.afterReturn(input))
                return terminated(source.finish());
              break;
            }
            if (
              (op === 0x03 || op === 0x48) &&
              input.offset + 1 === body.length &&
              body[input.offset] === 0x47
            )
              return terminated(source.finish());
            if (input.offset !== body.length) return fail("unsupported");
            return terminated(source.finish());
          case 0x49: {
            const values = args();
            if (source.pop().text !== "this") return fail("unsupported");
            source.emit(`super(${values});`);
            break;
          }
          case 0x4a:
            source.push(access("constructprop"));
            break;
          case 0x53: {
            const count = input.uint();
            if (count >= source.stack.length) return fail("malformed");
            if (count !== 1) return fail("unsupported");
            const parameter = source.pop().text;
            const base = source.pop().text;
            source.push(`${lexical("AVM2")}.applytype(${base}, ${parameter})`);
            break;
          }
          case 0x55:
          case 0x56:
            source.push(collection(source, input.uint(), op === 0x55));
            break;
          case 0x5d:
          case 0x5e: {
            const id = input.uint();
            const scope = { id, strict: op === 0x5d };
            let text = "";
            if (pools.lookupKeys?.has(id)) {
              limits.scopeAccess?.();
              text = locals.scopeExpression(scope);
              source.charge(text);
            } else typeReference(id);
            source.stack.push({ text, scope });
            break;
          }
          case 0x60: {
            const id = input.uint();
            const key = pools.lookupKeys?.get(id);
            if (typeof key === "object" && "privateIndex" in key) {
              limits.scopeAccess?.();
              const notation = lexical("AVM2");
              source.push(
                `${notation}.getlex(${lookupLabel(source, notation, id, key)})`,
              );
            } else source.push(lexical(typeReference(id).text), "lexical");
            break;
          }
          case 0x61:
          case 0x68:
            writeProperty(op);
            break;
          case 0x64:
            limits.scopeAccess?.();
            if (!scopes && !limits.initialScope) return fail("malformed");
            source.push(`${lexical("AVM2")}.global`);
            break;
          case 0x65:
            source.push(locals.scopeSlot(input));
            break;
          case 0x59:
          case 0x66: {
            const id = input.uint();
            if (!id || pools.names[id] === undefined) return fail("malformed");
            if (op === 0x59) source.push(access("getdescendants", id));
            else if (
              source.stack.at(-1)?.scope?.id === id &&
              !pools.lookupKeys?.has(id)
            ) {
              source.push(member(typeReference(id)), "lexical");
            } else source.push(access("getproperty", id));
            break;
          }
          case 0x6a:
            source.push(access("deleteproperty"), "delete");
            break;
          case 0x6c: {
            const index = input.uint();
            if (!index) return fail("malformed");
            source.push(
              `${lexical("AVM2")}.getslot(${source.pop().text}, ${index})`,
            );
            break;
          }
          case 0x6d: {
            const index = input.uint();
            if (!index) return fail("malformed");
            const value = source.pop().text;
            const owner = source.pop().text;
            source.emit(
              `${lexical("AVM2")}.setslot(${owner}, ${index}, ${value});`,
            );
            break;
          }
          case 0x70:
            source.push(`${lexical("String")}(${source.pop().text})`, "string");
            break;
          case 0x82:
            source.stack.push(source.pop());
            break;
          case 0x80:
            coerce(source, staticType(), lexical);
            break;
          case 0x85:
          case 0x89:
            coerce(source, op === 0x85 ? "String" : "Object", lexical);
            break;
          case 0x86:
          case 0xb2: {
            const type = lexical(staticType());
            source.push(
              `(${source.pop().text} ${op === 0xb2 ? "is" : "as"} ${type})`,
            );
            break;
          }
          case 0x87:
          case 0xb3: {
            const type = source.pop();
            if (type.known === "local") {
              const opName = op === 0xb3 ? "istypelate" : "astypelate";
              source.push(
                `${lexical("AVM2")}.${opName}(${source.pop().text}, ${type.text})`,
              );
              break;
            }
            if (type.known !== "lexical") return fail("unsupported");
            source.push(
              `(${source.pop().text} ${op === 0xb3 ? "is" : "as"} ${type.text})`,
            );
            break;
          }
          case 0x62:
          case 0xd0:
          case 0xd1:
          case 0xd2:
          case 0xd3: {
            const index = op === 0x62 ? input.uint() : op - 0xd0;
            source.push(locals.read(index), "local");
            break;
          }
          case 0x63:
          case 0xd4:
          case 0xd5:
          case 0xd6:
          case 0xd7:
            locals.assign(
              op === 0x63 ? input.uint() : op - 0xd4,
              branches.active,
              branches.singleGuardEnd,
              branches.loopBodyEnd,
            );
            break;
          case 0x92:
          case 0x94:
          case 0xc2:
          case 0xc3:
            locals.updateNumeric(
              input.uint(),
              op === 0x92 || op === 0xc2 ? "+" : "-",
              op === 0x92 || op === 0x94 ? "Number" : "int",
              input,
              readIndex,
              branches.startsLoopTest,
            );
            break;
          case 0xef:
          case 0xf0:
          case 0xf1:
            input.readDebug(op, pools.strings);
            branches.afterDebug(input);
            break;
          default:
            return fail("unsupported");
        }
      if (locals.stackDepth > limits.maxStack) return fail("malformed");
    }
    if (limits.allowFallthrough) {
      source.offset = input.offset;
      branches.beforeInstruction();
      if (branches.active) return fail("unsupported");
      return { source: source.finish(), fallsThrough: true };
    }
    throw new ScriptStop("malformed", input.offset);
  });

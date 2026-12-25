import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
import { readAvm1Enumeration } from "./swfAvm1Enumeration.js";
import { readAvm1Try } from "./swfAvm1Try.js";
import {
  readAvm1Switch,
  readRegisterSwitch,
  type SwitchReaders,
} from "./swfAvm1Switch.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import {
  type Avm1Operand,
  inferScript,
  isScriptIdentifierName,
  scriptIdentifier,
  ScriptExpressions,
  ScriptStop,
  type ScriptValue,
} from "./swfScriptExpressions.js";

const operators = new Map<number, string>([
  [0x0b, "-"],
  [0x0c, "*"],
  [0x0d, "/"],
  [0x3f, "%"],
  [0x47, "+"],
  [0x48, "<"],
  [0x49, "=="],
  [0x60, "&"],
  [0x61, "|"],
  [0x62, "^"],
  [0x63, "<<"],
  [0x64, ">>"],
  [0x65, ">>>"],
  [0x66, "==="],
  [0x67, ">"],
]);

const operatorVersions = new Map<number, number>([
  [0x3f, 5],
  [0x47, 5],
  [0x48, 5],
  [0x49, 5],
  [0x60, 5],
  [0x61, 5],
  [0x62, 5],
  [0x63, 5],
  [0x64, 5],
  [0x65, 5],
  [0x66, 6],
  [0x67, 6],
]);

const timeline = new Map<number, string>([
  [0x04, "nextFrame"],
  [0x05, "prevFrame"],
  [0x06, "play"],
  [0x07, "stop"],
  [0x08, "toggleHighQuality"],
  [0x09, "stopAllSounds"],
]);

const identifier = (name: ScriptValue, offset: number) =>
  scriptIdentifier(name.literal, offset);

const printedNames = new Set([
  ...timeline.values(),
  "gotoAndStop",
  "gotoAndPlay",
  "trace",
  "undefined",
  "NaN",
  "Infinity",
]);

const foldedPrintedNames = new Set(
  [...printedNames].map((name) => name.toLowerCase()),
);

const bindingKey = (name: string, caseInsensitive: boolean) =>
  caseInsensitive ? name.toLowerCase() : name;

const checkedKey = (name: string, caseInsensitive: boolean, offset: number) => {
  const key = bindingKey(name, caseInsensitive);
  if ((caseInsensitive ? foldedPrintedNames : printedNames).has(key))
    throw new ScriptStop("unsupported", offset);
  return key;
};

interface ActionBindings {
  readonly registers: Map<number, string>;
  readonly limit: number | undefined;
  readonly references: Set<string>;
  readonly generatedNames: Set<string>;
  readonly unavailable: Set<string>;
  readonly parameters: ReadonlyMap<string, string>;
  readonly caseInsensitive: boolean;
  readonly actionEnd: number;
  readonly parent: ActionBindings | undefined;
}

const registerName = /^register(?:0|[1-9]\d{0,2})_?$/u;

const variable = (name: string, bindings: ActionBindings, offset: number) => {
  const key = checkedKey(name, bindings.caseInsensitive, offset);
  for (
    let scope: ActionBindings | undefined = bindings;
    scope;
    scope = scope.parent
  ) {
    if (registerName.test(key) || /^element[1-9]\d*$/u.test(key)) {
      if (scope.generatedNames.has(key))
        throw new ScriptStop("unsupported", offset);
      scope.references.add(key);
    }
    if (scope.unavailable.has(key)) throw new ScriptStop("unsupported", offset);
    const parameter = scope.parameters.get(key);
    if (parameter !== undefined) return parameter;
    if (key === "this" || key === "arguments") break;
  }
  return name;
};

const globalRegisters = ["register0", "register1", "register2", "register3"];
const timelineNames = new Set(["this", "_root", "_parent", "_global"]);

const timelineReceiver = (value: ScriptValue, bindings: ActionBindings) =>
  typeof value.operand === "object"
    ? value.operand.timeline
    : timelineNames.has(
        bindings.caseInsensitive ? value.text.toLowerCase() : value.text,
      );
const canDiscard = ({ operand }: ScriptValue) =>
  operand === "call" ||
  operand === "delete" ||
  (typeof operand === "object" && operand.discardable);

const member = (
  receiver: ScriptValue,
  key: ScriptValue,
  bindings: ActionBindings,
  offset: number,
) => {
  const access = `(${receiver.text})[${key.text}]`;
  if (
    receiver.operand === "constant" ||
    receiver.literal !== undefined ||
    typeof receiver.operand === "number"
  )
    return access;
  const name = bindings.caseInsensitive
    ? key.literal?.toLowerCase()
    : key.literal;
  const dynamic =
    name === undefined &&
    typeof key.operand !== "number" &&
    (!bindings.parent || timelineReceiver(receiver, bindings));
  if (dynamic || (name !== undefined && globalRegisters.includes(name))) {
    let script = bindings;
    while (script.parent) script = script.parent;
    for (const register of globalRegisters) {
      if (!dynamic && name !== register) continue;
      if (script.generatedNames.has(register))
        throw new ScriptStop("unsupported", offset);
      script.references.add(register);
    }
  }
  return access;
};

const pushOperand = (
  source: ScriptExpressions,
  text: string,
  operand: Avm1Operand,
) => {
  source.charge(text);
  source.stack.push({ text, operand });
};

interface ActionPool {
  readonly values: readonly ScriptValue[];
  readonly registerNames: ReadonlySet<string>;
}

const readOperands = (
  code: number,
  body: Buffer,
  version: number,
  source: ScriptExpressions,
  pool: ActionPool,
  bindings: ActionBindings,
): ActionPool => {
  const size = body.length;
  const offset = source.offset;
  if ((code === 0x96 && version < 4) || (code === 0x88 && version < 5))
    throw new ScriptStop("unsupported", offset);
  const data = new BinaryReader(body, true, "swf");
  let at = 0;
  const invalid = (): never => {
    throw new ScriptStop("malformed", offset);
  };
  const string = () => {
    const end = body.indexOf(0, at);
    if (end === -1) return invalid();
    const raw = body.subarray(at, end);
    if (version < 6 && raw.some((byte) => byte > 127))
      throw new ScriptStop("unsupported", offset);
    const literal = decodeUtf8PreservingBomOrNull(raw);
    if (literal === null) return invalid();
    at = end + 1;
    return source.string(literal);
  };

  const readValue = () => {
    const kind = data.u8(at++);
    if (version < 5 && kind >= 2) throw new ScriptStop("unsupported", offset);
    if (kind === 0) {
      source.stack.push(string());
    } else if (kind === 2 || kind === 3) {
      pushOperand(
        source,
        kind === 2 ? "null" : "undefined",
        kind === 2 ? "constant" : "undefined",
      );
    } else if (kind === 4) {
      if (at === size) return invalid();
      const name = bindings.registers.get(data.u8(at++));
      if (!name || name === "super")
        throw new ScriptStop("unsupported", offset);
      pushOperand(source, name, "reference");
    } else if (kind === 5) {
      if (at === size) return invalid();
      pushOperand(source, data.u8(at++) === 0 ? "false" : "true", "constant");
    } else if (kind === 1 || kind === 7) {
      if (size - at < 4) return invalid();
      const value = kind === 1 ? data.f32(at) : data.i32(at);
      pushOperand(source, Object.is(value, -0) ? "-0" : String(value), value);
      at += 4;
    } else if (kind === 6) {
      if (size - at < 8) return invalid();
      const words = Buffer.concat([
        body.subarray(at + 4, at + 8),
        body.subarray(at, at + 4),
      ]);
      const value = new BinaryReader(words, true, "swf").f64(0);
      pushOperand(source, Object.is(value, -0) ? "-0" : String(value), value);
      at += 8;
    } else if (kind === 8 || kind === 9) {
      if (size - at < (kind === 8 ? 1 : 2)) return invalid();
      const value = pool.values[kind === 8 ? data.u8(at) : data.u16(at)];
      if (!value) return invalid();
      source.charge(value.text);
      source.stack.push(value);
      at += kind === 8 ? 1 : 2;
    } else throw new ScriptStop("unsupported", offset);
  };

  if (code === 0x81 && version >= 3) {
    if (size !== 2) return invalid();
    source.emit(`gotoAndStop(${data.u16(0) + 1});`);
    return pool;
  }
  if (code === 0x9f && version >= 4) {
    if (!size) return invalid();
    const flags = data.u8(0);
    const bias = (flags & 2) !== 0;
    if (flags > 3 || size !== (bias ? 3 : 1)) return invalid();
    if (bias && data.u16(1) !== 0) throw new ScriptStop("unsupported", offset);
    const action = flags & 1 ? "gotoAndPlay" : "gotoAndStop";
    source.emit(`${action}(${source.pop().text});`);
    return pool;
  }
  if (code === 0x8c && version >= 3) {
    const label = string();
    if (
      !label.literal ||
      label.literal.includes(":") ||
      !Number.isNaN(Number(label.literal))
    )
      throw new ScriptStop("unsupported", offset);
    source.emit(`gotoAndStop(${label.text});`);
  } else if (code === 0x88) {
    if (size < 2) return invalid();
    const count = data.u16(0);
    at = 2;
    const values: ScriptValue[] = [];
    const registerNames = new Set<string>();
    for (let i = 0; i < count; i++) {
      const value = string();
      values.push(value);
      if (value.literal && value.literal.length <= "register255".length) {
        const name = bindingKey(value.literal, bindings.caseInsensitive);
        if (registerName.test(name)) registerNames.add(name);
      }
    }
    pool = { values, registerNames };
  } else if (code === 0x96) {
    while (at < size) {
      readValue();
    }
  } else throw new ScriptStop("unsupported", offset);
  if (at !== size) return invalid();
  return pool;
};

const mtascPropertyKeywords =
  /^(?:and|break|case|catch|class|continue|default|delete|do|dynamic|else|eq|extends|finally|for|function|ge|gt|if|ifFrameLoaded|implements|import|in|instanceof|interface|intrinsic|le|lt|ne|new|not|on|onClipEvent|or|private|public|return|static|switch|tellTarget|this|throw|try|typeof|var|void|while|with)$/u;

const objectKey = (name: string, quoted: string) =>
  isScriptIdentifierName(name) && !mtascPropertyKeywords.test(name)
    ? name
    : quoted;

interface ListOptions {
  objectVersion?: number;
  saved?: ReadonlySet<string>;
  calls?: string[];
}

const readList = (
  source: ScriptExpressions,
  { objectVersion, saved, calls }: ListOptions = {},
) => {
  const offset = source.offset;
  const count = source.pop().operand;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0)
    throw new ScriptStop("unsupported", offset);
  const keys = objectVersion === undefined ? undefined : new Set<string>();
  if (count * (keys ? 2 : 1) > source.stack.length)
    throw new ScriptStop("malformed", offset);
  const args: string[] = [];
  let readsRegister = false;
  for (let i = 0; i < count; i++) {
    const arg = source.pop();
    if (arg.operand === "call" && calls) {
      calls.push(arg.text);
      args.push("element" + calls.length);
      continue;
    }
    if (
      arg.literal === undefined &&
      typeof arg.operand !== "number" &&
      arg.operand !== "constant" &&
      arg.operand !== "undefined" &&
      !(
        arg.operand === "reference" &&
        (arg.text === "this" || saved?.has(arg.text))
      )
    )
      throw new ScriptStop("unsupported", offset);
    if (arg.operand === "reference" && arg.text !== "this")
      readsRegister = true;
    if (keys && objectVersion !== undefined) {
      const key = source.pop();
      if (key.literal === undefined)
        throw new ScriptStop("unsupported", offset);
      const name = objectVersion < 7 ? key.literal.toLowerCase() : key.literal;
      if (name === "__proto__" || keys.has(name))
        throw new ScriptStop("unsupported", offset);
      keys.add(name);
      args.push(objectKey(key.literal, key.text) + ": " + arg.text);
    } else args.push(arg.text);
  }
  if (keys) args.reverse();
  return { text: args.join(", "), readsRegister };
};

const isPrimitiveLiteral = (value: ScriptValue) =>
  value.literal !== undefined ||
  typeof value.operand === "number" ||
  value.operand === "undefined" ||
  (value.operand === "constant" &&
    ["true", "false", "null"].includes(value.text));

const readArray = (
  source: ScriptExpressions,
  bindings: ActionBindings | undefined,
) => {
  const calls: string[] = [];
  const values = readList(
    source,
    bindings && { calls, saved: bindings.generatedNames },
  );
  const text = "[" + values.text + "]";
  if (values.readsRegister) {
    if (calls.length) throw new ScriptStop("unsupported", source.offset);
    source.push(text);
    return;
  }
  if (!bindings || calls.length === 0) {
    pushOperand(source, text, "constant");
    return;
  }

  if (!source.stack.every(isPrimitiveLiteral))
    throw new ScriptStop("unsupported", source.offset);

  const pending = source.stack.splice(0);
  for (let i = calls.length; i > 0; i--) {
    const name = "element" + i;
    if (
      bindings.references.has(name) ||
      bindings.parameters.has(name) ||
      bindings.unavailable.has(name)
    )
      throw new ScriptStop("unsupported", source.offset);
    const prefix = bindings.generatedNames.has(name) ? "" : "var ";
    source.emit(prefix + name + " = " + calls[i - 1] + ";");
    bindings.generatedNames.add(name);
  }
  for (const value of pending) source.stack.push(value);
  source.push(text);
};

const readCall = (
  code: number,
  source: ScriptExpressions,
  bindings: ActionBindings,
) => {
  const offset = source.offset;
  const name = source.pop();
  let callee: string;
  if (code === 0x52 || code === 0x53) {
    const receiver = source.pop();
    if (name.literal === "" || name.operand === "undefined") {
      if (receiver.operand !== "reference")
        throw new ScriptStop("unsupported", offset);
      callee = `(${receiver.text})`;
    } else {
      if (name.literal === undefined)
        throw new ScriptStop("unsupported", offset);
      callee = member(receiver, name, bindings, offset);
    }
  } else callee = variable(identifier(name, offset), bindings, offset);
  const saved =
    code === 0x3d && !bindings.parent
      ? new Set(bindings.registers.values())
      : undefined;
  const args = readList(source, saved && { saved }).text;
  const prefix = code === 0x40 || code === 0x53 ? "new " : "";
  pushOperand(source, `${prefix}${callee}(${args})`, "call");
};

interface VariableWrite {
  name: string;
  line: string;
  count: number;
  update: boolean;
}

const numericStep = (source: ScriptExpressions, op: number) => {
  const value = source.pop();
  const operator = op === 0x50 ? "++" : "--";
  const text = `(${value.text} - ${op === 0x50 ? "(-1)" : "1"})`;
  source.charge(text);
  source.stack.push(
    value.operand === "reference"
      ? { text, update: { name: value.text, operator } }
      : { text },
  );
};

const readAction = (
  code: number,
  source: ScriptExpressions,
  bindings: ActionBindings,
): VariableWrite | undefined => {
  const offset = source.offset;
  const action = timeline.get(code);
  const operator = operators.get(code);
  if (action) source.emit(`${action}();`);
  else if (operator) source.binary(operator);
  else if (code === 0x26) source.emit(`trace(${source.pop().text});`);
  else if (code === 0x12) {
    const negated = source.pop().text;
    const text = `!(${negated})`;
    source.charge(text);
    source.stack.push({ text, negated });
  } else if (code === 0x50 || code === 0x51) numericStep(source, code);
  else if (code === 0x3d || code === 0x40 || code === 0x52 || code === 0x53)
    readCall(code, source, bindings);
  else if (code === 0x3a || code === 0x3b) {
    const key = source.pop();
    const target =
      code === 0x3a
        ? member(source.pop(), key, bindings, offset)
        : bindingName(
            variable(identifier(key, offset), bindings, offset),
            offset,
            bindings.caseInsensitive,
          );
    pushOperand(source, `delete ${target}`, "delete");
  } else if (code === 0x17) {
    const result = source.pop();
    if (!canDiscard(result)) throw new ScriptStop("unsupported", offset);
    source.emit(result.text + ";");
  } else if (code === 0x1c) {
    const name = source.pop();
    pushOperand(
      source,
      variable(
        name.literal === "this" ? "this" : identifier(name, offset),
        bindings,
        offset,
      ),
      "reference",
    );
  } else if (code === 0x1d || code === 0x3c || code === 0x41) {
    const value = code === 0x41 ? undefined : source.pop();
    const name = bindingName(
      variable(identifier(source.pop(), offset), bindings, offset),
      offset,
      bindings.caseInsensitive,
    );
    if (value === undefined) {
      source.emit(`var ${name};`);
      return undefined;
    }
    const update =
      code === 0x1d && value.update?.name === name ? value.update : undefined;
    const line = update
      ? name + update.operator
      : `${code === 0x3c ? "var " : ""}${name} = ${value.text}`;
    source.emit(line + ";");
    return {
      name,
      line,
      count: source.statements.length,
      update: update !== undefined,
    };
  } else if (code === 0x4e) {
    const key = source.pop();
    source.push(member(source.pop(), key, bindings, offset));
  } else if (code === 0x4f) {
    const value = source.pop();
    const key = source.pop();
    const field = member(source.pop(), key, bindings, offset);
    source.emit(`${field} = ${value.text};`);
  } else throw new ScriptStop("unsupported", offset);
  return undefined;
};

const preloads = [
  [1, 2, "this"],
  [4, 8, "arguments"],
  [16, 32, "super"],
  [64, 0, "_root"],
  [128, 0, "_parent"],
  [256, 0, "_global"],
] as const;

const preloadNames = new Set<string>(preloads.map(([, , name]) => name));

const bindingName = (
  name: string,
  offset: number,
  caseInsensitive: boolean,
) => {
  if (preloadNames.has(checkedKey(name, caseInsensitive, offset)))
    throw new ScriptStop("unsupported", offset);
  return name;
};

const functionHeader = (
  code: number,
  header: Buffer,
  offset: number,
  caseInsensitive: boolean,
) => {
  const reader = new BinaryReader(header, true, "swf");
  let at = 0;
  const name = () => {
    const end = header.indexOf(0, at);
    if (end < 0) throw new ScriptStop("malformed", offset);
    const word = decodeUtf8PreservingBomOrNull(header.subarray(at, end));
    if (word === null) throw new ScriptStop("malformed", offset);
    at = end + 1;
    return word;
  };
  const binding = name();
  const functionName =
    binding === ""
      ? null
      : bindingName(scriptIdentifier(binding, offset), offset, caseInsensitive);
  const count = reader.u16(at);
  at += 2;
  const registers = new Map<number, string>();
  const unavailable = new Set<string>();
  const limit = code === 0x8e ? reader.u8(at) : 0;
  const bind = (index: number, param: string) => {
    if (index > limit || registers.has(index))
      throw new ScriptStop("malformed", offset);
    registers.set(index, param);
    unavailable.add(bindingKey(param, caseInsensitive));
  };
  if (code === 0x8e) {
    const flags = reader.u16(at + 1);
    if (flags & 0xfe00) throw new ScriptStop("unsupported", offset);
    for (const [preload, suppress, variableName] of preloads) {
      if (flags & suppress) {
        if (flags & preload) throw new ScriptStop("malformed", offset);
        unavailable.add(variableName);
      }
      if (flags & preload) bind(registers.size + 1, variableName);
    }
    at += 3;
  }
  if (at + count * (code === 0x8e ? 2 : 1) + 2 > header.length)
    throw new ScriptStop("malformed", offset);
  const parameters = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const slot = code === 0x8e ? reader.u8(at++) : 0;
    const raw = name();
    const param = bindingName(
      scriptIdentifier(slot && !raw ? `arg${i + 1}` : raw, offset),
      offset,
      caseInsensitive,
    );
    const key = bindingKey(param, caseInsensitive);
    if (parameters.has(key) || unavailable.has(key))
      throw new ScriptStop("unsupported", offset);
    if (slot) bind(slot, param);
    parameters.set(key, param);
  }
  if (at + 2 !== header.length) throw new ScriptStop("malformed", offset);
  return {
    length: reader.u16(at),
    bindings: {
      registers,
      unavailable,
      parameters,
      limit: code === 0x8e ? limit : undefined,
      references: new Set<string>(),
      generatedNames: new Set<string>(),
    },
    functionName,
    signature: `function(${[...parameters.values()].join(", ")})`,
  };
};

const registerBinding = (
  index: number,
  bindings: ActionBindings,
  pool: ActionPool,
  canDeclare: boolean,
  offset: number,
) => {
  if (bindings.limit === undefined || (index === 0 && bindings.limit === 0))
    throw new ScriptStop("unsupported", offset);
  if (index > bindings.limit) throw new ScriptStop("malformed", offset);
  const existing = bindings.registers.get(index);
  const base = "register" + index;
  const name =
    existing ??
    (bindings.parent && pool.registerNames.has(base) ? base + "_" : base);
  if (!existing) {
    if (
      !canDeclare ||
      bindings.unavailable.has(name) ||
      bindings.parameters.has(name) ||
      bindings.references.has(name)
    )
      throw new ScriptStop("unsupported", offset);
    bindings.registers.set(index, name);
    bindings.generatedNames.add(name);
  } else if (preloadNames.has(name))
    throw new ScriptStop("unsupported", offset);
  return { existing, name };
};

const storeRegister = (
  body: Buffer,
  source: ScriptExpressions,
  bindings: ActionBindings,
  pool: ActionPool,
  canDeclare: boolean,
  next: number | undefined,
) => {
  const offset = source.offset;
  if (body.length !== 1) throw new ScriptStop("malformed", offset);
  const index = body[0]!;
  const { existing, name } = registerBinding(
    index,
    bindings,
    pool,
    canDeclare,
    offset,
  );
  const value = source.pop();
  const update =
    existing && value.update?.name === name ? value.update.operator : undefined;
  if (next === 0x4f && !bindings.parent && source.stack.length === 2) {
    const key = source.pop();
    const field = member(source.pop(), key, bindings, offset);
    if (!existing) source.emit("var " + name + ";");
    const assignment = update ? update + name : name + " = " + value.text;
    source.emit(`${field} = (${assignment});`);
    return true;
  }
  if (update) source.emit(name + update + ";");
  else source.emit((existing ? "" : "var ") + name + " = " + value.text + ";");
  if (next !== 0x17) pushOperand(source, name, "reference");
  return next === 0x17;
};

const catchBinding = (
  binding: string | number,
  bindings: ActionBindings,
  offset: number,
) => {
  if (typeof binding === "string")
    return {
      name: bindingName(
        variable(scriptIdentifier(binding, offset), bindings, offset),
        offset,
        bindings.caseInsensitive,
      ),
      bindings,
    };
  const name = "caught" + binding;
  if (
    !bindings.parent ||
    bindings.limit === undefined ||
    binding === 0 ||
    binding > bindings.limit ||
    bindings.registers.has(binding) ||
    bindings.parameters.has(name)
  )
    throw new ScriptStop("unsupported", offset);
  return {
    name,
    bindings: {
      ...bindings,
      registers: new Map(bindings.registers).set(binding, name),
      unavailable: new Set(bindings.unavailable).add(name),
    },
  };
};

const braced = (body: string) =>
  body ? `{\n  ${body.replaceAll("\n", "\n  ")}\n}` : "{}";

const registerUpdate = (reader: BinaryReader, start: number, end: number) => {
  const length = end - start;
  if (length !== 11 && length !== 16) return false;
  const step = reader.range(start, length, "register update");
  const op = step[length - 6];
  return (
    step[0] === 0x96 &&
    reader.u16(start + 1) === length - 9 &&
    step[3] === 4 &&
    (length === 11
      ? op === 0x50 || op === 0x51
      : step[5] === 7 && (op === 0x47 || op === 0x0b)) &&
    step[length - 5] === 0x87 &&
    reader.u16(end - 4) === 1 &&
    step[length - 2] === step[4] &&
    step[length - 1] === 0x17
  );
};

interface Block {
  source: string;
  value?: ScriptValue;
  jump?: number;
  terminal?: boolean;
  step?: { name: string; line: string; body: string };
}

export const inferAvm1 = (
  bytes: Buffer,
  version: number,
  budget: Budget,
): SwfScriptSource =>
  inferScript(bytes, budget, (reader) => {
    const translate = (
      start: number,
      end: number,
      depth: number,
      pool: ActionPool,
      kind: "script" | "function" | "branch" | "alternate",
      scope: ActionBindings,
      loop?: { step: number; exit?: number },
      valueExit?: "jump" | "join",
    ): Block => {
      if (depth > 32) throw new ScriptStop("limited", start);
      const bindings =
        loop || (!scope.parent && (kind === "branch" || kind === "alternate"))
          ? { ...scope, registers: new Map(scope.registers) }
          : scope;
      const source = new ScriptExpressions(budget);
      const switchReaders: SwitchReaders = {
        literal(at, body) {
          const values = new ScriptExpressions(budget);
          values.offset = at;
          readOperands(0x96, body, version, values, pool, bindings);
          if (
            values.stack.length !== 1 ||
            values.stack[0]!.operand === "reference"
          )
            throw new ScriptStop("unsupported", at);
          return values.pop().text;
        },
        branch: (from, to) =>
          translate(from, to, depth + 1, pool, "branch", bindings),
        fail(status, at) {
          throw new ScriptStop(status, at);
        },
      };
      let cursor = start;
      let testStart = start;
      let testMark = 0;
      const statementStarts: number[] = [];
      let straightLineStart = start;
      let selectorSlot: { join: number; name: string } | undefined;
      let write: VariableWrite | undefined;
      let step: { start: number; update: string } | undefined;
      while (cursor < end) {
        const offset = cursor;
        source.offset = offset;
        if (source.stack.length === 0) {
          testStart = offset;
          testMark = source.statements.length;
          statementStarts[testMark] = offset;
        }
        const code = reader.u8(cursor++);
        if (
          step &&
          code !== 0x96 &&
          code !== 0x9d &&
          code !== 0x1c &&
          code !== 0x4e &&
          code !== 0x12 &&
          !operators.has(code)
        )
          throw new ScriptStop("unsupported", offset);
        if (code === 0) {
          if (cursor !== end || kind === "branch" || kind === "alternate")
            throw new ScriptStop("malformed", offset);
          return { source: source.finish() };
        }
        if (code === 0x55 && version >= 6) {
          if (
            !bindings.parent ||
            !bindings.limit ||
            (bindings.registers.has(0) &&
              (selectorSlot?.join !== testStart ||
                straightLineStart !== testStart)) ||
            source.stack.length !== 1
          )
            throw new ScriptStop("unsupported", offset);
          const object = source.pop();
          const enumeration = readAvm1Enumeration(reader, cursor, end);
          bindings.registers.delete(0);
          let target: string;
          let keyScope = bindings;
          if (typeof enumeration.key === "number") {
            keyScope = { ...bindings, registers: new Map(bindings.registers) };
            const { existing, name } = registerBinding(
              enumeration.key,
              keyScope,
              pool,
              true,
              enumeration.binding,
            );
            target = existing ?? "var " + name;
          } else {
            const name = new ScriptExpressions(budget);
            name.offset = enumeration.binding;
            readOperands(0x96, enumeration.key, version, name, pool, bindings);
            if (name.stack.length !== 1)
              throw new ScriptStop("unsupported", offset);
            const local = bindingName(
              variable(identifier(name.pop(), offset), bindings, offset),
              offset,
              bindings.caseInsensitive,
            );
            target = "var " + local;
          }
          const body = translate(
            enumeration.body,
            enumeration.back,
            depth + 1,
            pool,
            "branch",
            keyScope,
            enumeration.cleanup === undefined
              ? { step: cursor }
              : { step: cursor, exit: enumeration.cleanup },
          );
          if (
            body.terminal ||
            (body.jump !== undefined && body.jump !== enumeration.cleanup)
          )
            throw new ScriptStop("unsupported", offset);
          const lines =
            body.jump === undefined
              ? body.source
              : [body.source, "break;"].filter(Boolean).join("\n");
          source.emit(`for (${target} in ${object.text}) ${braced(lines)}`);
          cursor = enumeration.exit;
          straightLineStart = cursor;
          write = undefined;
          continue;
        }
        if (code === 0x4c && version >= 6) {
          if (source.stack.length !== 1)
            throw new ScriptStop("unsupported", offset);
          const selector = source.pop();
          const result = readAvm1Switch(reader, offset, end, switchReaders);
          source.emit(`switch (${selector.text}) {\n${result.body}\n}`);
          cursor = result.join;
          straightLineStart = cursor;
          continue;
        }
        if (
          (code === 0x3e && bindings.parent) ||
          (code === 0x2a && version >= 7)
        ) {
          if (
            cursor !== end &&
            !(cursor + 1 === end && reader.u8(cursor) === 0)
          )
            throw new ScriptStop("unsupported", offset);
          const keyword = code === 0x2a ? "throw" : "return";
          source.emit(`${keyword} ${source.pop().text};`);
          if (cursor === end && kind === "branch")
            return { source: source.finish(), terminal: true };
          continue;
        }
        if (version >= 5 && code === 0x42) {
          readArray(
            source,
            kind === "function" && source.statements.length === testMark
              ? bindings
              : undefined,
          );
          continue;
        }
        if (version >= 5 && code === 0x43) {
          const list = readList(source, { objectVersion: version }).text;
          pushOperand(source, list ? "{ " + list + " }" : "{}", "constant");
          continue;
        }
        if (code < 0x80) {
          if (
            version < 5 &&
            (code === 0x3a ||
              code === 0x3b ||
              code === 0x3c ||
              code === 0x41 ||
              code === 0x50 ||
              code === 0x51)
          )
            throw new ScriptStop("unsupported", offset);
          const requiredVersion = operatorVersions.get(code);
          if (requiredVersion !== undefined && version < requiredVersion)
            throw new ScriptStop("unsupported", offset);
          const assignment = readAction(code, source, bindings);
          if (assignment) write = assignment;
          continue;
        }
        if (cursor + 2 > end) throw new ScriptStop("malformed", offset);
        const size = reader.u16(cursor);
        cursor += 2;
        if (cursor + size > end) throw new ScriptStop("malformed", offset);
        const body = reader.range(cursor, size, "action");
        cursor += size;
        if (code === 0x87 && version >= (bindings.parent ? 6 : 5)) {
          const next = cursor < end ? reader.u8(cursor) : undefined;
          if (body[0] === 0 && selectorSlot) {
            bindings.registers.set(0, selectorSlot.name);
            selectorSlot = undefined;
          }
          if (
            storeRegister(
              body,
              source,
              bindings,
              pool,
              !bindings.parent || kind === "function" || loop !== undefined,
              next,
            )
          ) {
            cursor++;
          } else if (version >= 6 && body[0] === 0 && next === 0x96) {
            const result = readRegisterSwitch(
              reader,
              cursor,
              end,
              switchReaders,
            );
            if (result) {
              const selector = source.pop();
              source.emit(`switch (${selector.text}) {\n${result.body}\n}`);
              cursor = result.join;
              if (kind === "function")
                selectorSlot = { join: cursor, name: selector.text };
            }
          }
          straightLineStart = cursor;
          continue;
        }
        if (code === 0x9b || code === 0x8e) {
          let fn: ReturnType<typeof functionHeader>;
          try {
            fn = functionHeader(code, body, offset, bindings.caseInsensitive);
          } catch (cause) {
            if (cause instanceof BinaryFormatFailure)
              throw new ScriptStop("malformed", offset);
            throw cause;
          }
          if (cursor + fn.length > end)
            throw new ScriptStop("malformed", offset);
          const block = translate(
            cursor,
            cursor + fn.length,
            depth + 1,
            pool,
            "function",
            {
              ...fn.bindings,
              caseInsensitive: version < 7,
              actionEnd: cursor + fn.length,
              parent: bindings,
            },
          );
          const value = `${fn.signature} ${braced(block.source)}`;
          if (fn.functionName === null) source.push(value);
          else
            source.emit(
              `var ${variable(fn.functionName, bindings, offset)} = ${value};`,
            );
          cursor += fn.length;
          straightLineStart = cursor;
          continue;
        }
        if (code === 0x8f && version >= 7) {
          if (source.stack.length) throw new ScriptStop("unsupported", offset);
          const { tryEnd, catchEnd, next, binding, hasFinally } = readAvm1Try(
            body,
            cursor,
            end,
            (status) => {
              throw new ScriptStop(status, offset);
            },
          );
          const arm = (from: number, to: number, scope = bindings) =>
            braced(
              translate(from, to, depth + 1, pool, "alternate", scope).source,
            );
          let text = "try " + arm(cursor, tryEnd);
          if (binding !== undefined) {
            const caught = catchBinding(binding, bindings, offset);
            const handler = arm(tryEnd, catchEnd, caught.bindings);
            text += ` catch (${caught.name}) ${handler}`;
          }
          if (hasFinally) text += " finally " + arm(catchEnd, next);
          source.emit(text);
          cursor = next;
          straightLineStart = cursor;
          continue;
        }
        if (code === 0x99 || code === 0x9d) {
          if (size !== 2) throw new ScriptStop("malformed", offset);
          const target = cursor + reader.i16(cursor - 2);
          if (code === 0x99) {
            if (
              version >= 6 &&
              bindings.parent &&
              !source.stack.length &&
              target <= end &&
              registerUpdate(reader, cursor, target)
            ) {
              const update = translate(
                cursor,
                target,
                depth + 1,
                pool,
                "alternate",
                bindings,
              );
              step = { start: cursor, update: update.source.slice(0, -1) };
              cursor = target;
              straightLineStart = target;
              write = undefined;
              continue;
            }
            if (kind !== "branch" || cursor !== end)
              throw new ScriptStop("unsupported", offset);
            if (
              valueExit === "jump" &&
              target > cursor &&
              !source.statements.length &&
              source.stack.length === 1
            )
              return { source: "", jump: target, value: source.pop() };
            const block: Block = { source: source.finish(), jump: target };
            if (write?.update && write.count === source.statements.length) {
              block.step = {
                name: write.name,
                line: write.line,
                body: source.statements.slice(0, -1).join("\n"),
              };
            }
            return block;
          }
          if (target > end)
            throw new ScriptStop(
              target > bindings.actionEnd ? "malformed" : "unsupported",
              offset,
            );
          if (target <= cursor) {
            if (step) throw new ScriptStop("unsupported", offset);
            const first =
              target < straightLineStart
                ? -1
                : statementStarts.lastIndexOf(target);
            if (
              version < 4 ||
              first < 0 ||
              first >= testMark ||
              source.stack.length !== 1
            )
              throw new ScriptStop("unsupported", offset);
            if (depth === 32) throw new ScriptStop("limited", target);
            const condition = source.pop();
            const lines = source.statements.splice(first).join("\n");
            statementStarts.length = first;
            source.emit(`do ${braced(lines)} while (${condition.text});`);
            write = undefined;
            straightLineStart = cursor;
            continue;
          }
          const condition = source.pop();
          const skipped = translate(
            cursor,
            target,
            depth + 1,
            pool,
            "branch",
            bindings,
            step ? { step: step.start, exit: target } : undefined,
            step ? undefined : "jump",
          );
          if (source.stack.length && skipped.value === undefined)
            throw new ScriptStop("unsupported", offset);
          cursor = target;
          const test = condition.negated ?? `!(${condition.text})`;
          if (step) {
            if (skipped.jump !== step.start)
              throw new ScriptStop("unsupported", offset);
            source.emit(
              `for (; ${test}; ${step.update}) ${braced(skipped.source)}`,
            );
            step = undefined;
          } else if (
            loop &&
            skipped.value === undefined &&
            skipped.jump !== undefined &&
            (skipped.jump === loop.step || skipped.jump === loop.exit)
          ) {
            const transfer =
              skipped.jump === loop.step ? "continue;" : "break;";
            const lines = skipped.source
              ? skipped.source + "\n" + transfer
              : transfer;
            source.emit(`if (${test}) ${braced(lines)}`);
          } else if (skipped.jump === undefined || skipped.jump === testStart) {
            if (
              skipped.jump === testStart &&
              testMark < source.statements.length
            ) {
              const lines = source.statements.splice(testMark);
              lines.push(`if (${condition.text}) { break; }`);
              if (skipped.source) lines.push(skipped.source);
              source.emit(`while (true) ${braced(lines.join("\n"))}`);
              write = undefined;
            } else if (
              skipped.jump === testStart &&
              skipped.step &&
              write &&
              !write.update &&
              write.name === skipped.step.name &&
              write.count === source.statements.length
            ) {
              source.statements.pop();
              source.emit(
                `for (${write.line}; ${test}; ${skipped.step.line}) ${braced(skipped.step.body)}`,
              );
              write = undefined;
            } else {
              const keyword = skipped.jump === undefined ? "if" : "while";
              source.emit(`${keyword} (${test}) ${braced(skipped.source)}`);
            }
          } else {
            if (skipped.jump <= target)
              throw new ScriptStop("unsupported", offset);
            if (skipped.jump > end)
              throw new ScriptStop(
                skipped.jump > bindings.actionEnd ? "malformed" : "unsupported",
                offset,
              );
            const taken = translate(
              target,
              skipped.jump,
              depth + 1,
              pool,
              "alternate",
              bindings,
              undefined,
              skipped.value === undefined ? undefined : "join",
            );
            cursor = skipped.jump;
            if (skipped.value !== undefined) {
              if (taken.value === undefined)
                throw new ScriptStop("unsupported", offset);
              pushOperand(
                source,
                `(${condition.text} ? ${taken.value.text} : ${skipped.value.text})`,
                {
                  timeline:
                    timelineReceiver(taken.value, bindings) ||
                    timelineReceiver(skipped.value, bindings),
                  discardable:
                    canDiscard(taken.value) && canDiscard(skipped.value),
                },
              );
              continue;
            }
            source.emit(
              `if (${condition.text}) ${braced(taken.source)} else ${braced(skipped.source)}`,
            );
          }
          straightLineStart = cursor;
          continue;
        }
        if (code === 0x88 && (kind === "branch" || kind === "alternate"))
          throw new ScriptStop("unsupported", offset);
        pool = readOperands(code, body, version, source, pool, bindings);
        if (code === 0x88) straightLineStart = cursor;
      }
      if (step) throw new ScriptStop("unsupported", step.start);
      if (kind === "script") throw new ScriptStop("malformed", end);
      if (
        valueExit === "join" &&
        !source.statements.length &&
        source.stack.length === 1
      )
        return { source: "", value: source.pop() };
      return { source: source.finish() };
    };
    const pool: ActionPool = { values: [], registerNames: new Set() };
    return translate(0, bytes.length, 0, pool, "script", {
      registers: new Map(),
      limit: globalRegisters.length - 1,
      parameters: new Map(),
      unavailable: new Set(),
      references: new Set(),
      generatedNames: new Set(),
      caseInsensitive: version < 7,
      actionEnd: bytes.length,
      parent: undefined,
    }).source;
  });

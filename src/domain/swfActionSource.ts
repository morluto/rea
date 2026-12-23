import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import { jsonStringCharacterByteLength } from "./jsonStringByteLength.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
import { readAvm1Try } from "./swfAvm1Try.js";
import { readAvm1Switch } from "./swfAvm1Switch.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export class ScriptStop extends Error {
  constructor(
    readonly status: "unsupported" | "malformed" | "limited",
    readonly offset: number,
  ) {
    super(status);
  }
}

export const inferScript = (
  bytes: Buffer,
  budget: Budget,
  translate: (reader: BinaryReader) => string,
): SwfScriptSource => {
  if (!budget.tryCharge(bytes.length)) return { status: "limited", offset: 0 };
  try {
    const source = translate(new BinaryReader(bytes, true, "swf"));
    return { status: "inferred", source };
  } catch (cause) {
    if (cause instanceof ScriptStop)
      return { status: cause.status, offset: cause.offset };
    if (cause instanceof BinaryFormatFailure)
      return {
        status: "malformed",
        offset: cause.failure.offset ?? bytes.length,
      };
    throw cause;
  }
};

type Avm1Operand =
  | "constant"
  | "undefined"
  | "reference"
  | "call"
  | "delete"
  | number;

interface ScriptValue {
  readonly update?: { name: string; operator: "++" | "--" };
  readonly negated?: string;
  readonly operand?: Avm1Operand;
  readonly text: string;
  readonly literal?: string;
  readonly scope?: { id: number; strict: boolean };
  readonly namespace?: "public" | "AS3";
  readonly known?:
    | "string"
    | "null"
    | "undefined"
    | "lexical"
    | "call"
    | "local";
}

export const stringValue = (
  literal: string,
  reserve: (bytes: number) => void,
): ScriptValue => {
  reserve(literal.length + 2);
  let extra = 0;
  for (let i = 0; i < literal.length; i++) {
    const unit = literal.charCodeAt(i);
    const size =
      unit === 0x2028 || unit === 0x2029
        ? 6
        : jsonStringCharacterByteLength(literal, i);
    if (size === 4) i++;
    extra += size - (size === 4 ? 2 : 1);
  }
  if (extra) reserve(extra);
  return {
    text: JSON.stringify(literal)
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029"),
    literal,
  };
};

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

const timeline = new Map<number, string>([
  [0x04, "nextFrame"],
  [0x05, "prevFrame"],
  [0x06, "play"],
  [0x07, "stop"],
  [0x08, "toggleHighQuality"],
  [0x09, "stopAllSounds"],
]);

export class ScriptExpressions {
  readonly stack: ScriptValue[] = [];
  readonly statements: string[] = [];
  offset = 0;

  constructor(readonly budget: Budget) {}

  pop(allowScope = false): ScriptValue {
    const value = this.stack.pop();
    if (!value) throw new ScriptStop("malformed", this.offset);
    if (
      value.namespace !== undefined ||
      (value.scope !== undefined && !allowScope)
    )
      throw new ScriptStop("unsupported", this.offset);
    return value;
  }

  push(text: string, known?: ScriptValue["known"]): void {
    this.charge(text);
    this.stack.push(known ? { text, known } : { text });
  }

  string(literal: string): ScriptValue {
    return stringValue(literal, (bytes) =>
      this.budget.charge(bytes, () => new ScriptStop("limited", this.offset)),
    );
  }

  charge(text: string): void {
    if (
      text.length > this.budget.remaining ||
      !this.budget.tryCharge(Buffer.byteLength(text))
    )
      throw new ScriptStop("limited", this.offset);
  }

  emit(statement: string): void {
    if (this.stack.length !== 0)
      throw new ScriptStop("unsupported", this.offset);
    this.charge(statement + "\n");
    this.statements.push(statement);
  }

  binary(op: string): void {
    const right = this.pop();
    const left = this.pop();
    const concat =
      op === "+" && (left.known === "string" || right.known === "string");
    this.push(
      `(${left.text} ${op} ${right.text})`,
      concat ? "string" : undefined,
    );
  }

  finish(): string {
    if (this.stack.length !== 0)
      throw new ScriptStop("unsupported", this.offset);
    return this.statements.join("\n");
  }
}

export const scriptIdentifier = (
  name: string | undefined,
  offset: number,
): string => {
  if (
    name === undefined ||
    !/^[A-Za-z_$][\w$]*$/u.test(name) ||
    /^(?:abstract|as|boolean|break|byte|case|cast|catch|char|class|const|continue|debugger|default|delete|do|double|dynamic|each|else|enum|export|extends|false|final|finally|float|for|function|get|goto|if|implements|import|in|include|instanceof|int|interface|internal|is|long|namespace|native|new|null|override|package|private|protected|public|return|set|short|static|super|switch|synchronized|this|throw|throws|to|transient|true|try|typeof|use|var|virtual|void|volatile|while|with|yield)$/u.test(
      name,
    )
  )
    throw new ScriptStop("unsupported", offset);
  return name;
};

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

interface FunctionBindings {
  readonly registers: Map<number, string>;
  readonly limit: number | undefined;
  readonly references: Set<string>;
  readonly unavailable: Set<string>;
  readonly parameters: ReadonlySet<string>;
  readonly parent: FunctionBindings | undefined;
}

const variable = (
  name: string,
  bindings: FunctionBindings | undefined,
  offset: number,
) => {
  if (printedNames.has(name)) throw new ScriptStop("unsupported", offset);
  for (let scope = bindings; scope; scope = scope.parent) {
    if (/^register[1-9]\d{0,2}$/u.test(name)) scope.references.add(name);
    if (scope.unavailable.has(name))
      throw new ScriptStop("unsupported", offset);
    if (scope.parameters.has(name) || name === "this" || name === "arguments")
      break;
  }
  return name;
};

const pushOperand = (
  source: ScriptExpressions,
  text: string,
  operand: Avm1Operand,
) => {
  source.charge(text);
  source.stack.push({ text, operand });
};

const readOperands = (
  code: number,
  body: Buffer,
  version: number,
  source: ScriptExpressions,
  pool: ScriptValue[],
  bindings: FunctionBindings | undefined,
): ScriptValue[] => {
  const size = body.length;
  const offset = source.offset;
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
      const name = bindings?.registers.get(data.u8(at++));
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
      const value = pool[kind === 8 ? data.u8(at) : data.u16(at)];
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
    pool = [];
    for (let i = 0; i < count; i++) {
      pool.push(string());
    }
  } else if (code === 0x96) {
    while (at < size) {
      readValue();
    }
  } else throw new ScriptStop("unsupported", offset);
  if (at !== size) return invalid();
  return pool;
};

const literalList = (source: ScriptExpressions, objectVersion?: number) => {
  const offset = source.offset;
  const count = source.pop().operand;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0)
    throw new ScriptStop("unsupported", offset);
  const keys = objectVersion === undefined ? undefined : new Set<string>();
  if (count * (keys ? 2 : 1) > source.stack.length)
    throw new ScriptStop("malformed", offset);
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const arg = source.pop();
    if (
      arg.literal === undefined &&
      typeof arg.operand !== "number" &&
      arg.operand !== "constant" &&
      arg.operand !== "undefined"
    )
      throw new ScriptStop("unsupported", offset);
    if (keys && objectVersion !== undefined) {
      const key = source.pop();
      if (key.literal === undefined)
        throw new ScriptStop("unsupported", offset);
      const name = objectVersion < 7 ? key.literal.toLowerCase() : key.literal;
      if (name === "__proto__" || keys.has(name))
        throw new ScriptStop("unsupported", offset);
      keys.add(name);
      args.push(key.text + ": " + arg.text);
    } else args.push(arg.text);
  }
  return args.join(", ");
};

const readCall = (
  code: number,
  source: ScriptExpressions,
  bindings: FunctionBindings | undefined,
) => {
  const offset = source.offset;
  const name = source.pop();
  let callee: string;
  if (code === 0x52 || code === 0x53) {
    const receiver = source.pop();
    if (
      name.literal === "" ||
      (code === 0x52 && name.operand === "undefined")
    ) {
      if (receiver.operand !== "reference")
        throw new ScriptStop("unsupported", offset);
      callee = `(${receiver.text})`;
    } else {
      if (name.literal === undefined)
        throw new ScriptStop("unsupported", offset);
      callee = `(${receiver.text})[${name.text}]`;
    }
  } else callee = variable(identifier(name, offset), bindings, offset);
  const args = literalList(source);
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
  const text = `(+(${value.text}) ${operator[0]} 1)`;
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
  bindings: FunctionBindings | undefined,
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
        ? `(${source.pop().text})[${key.text}]`
        : bindingName(
            variable(identifier(key, offset), bindings, offset),
            offset,
          );
    pushOperand(source, `delete ${target}`, "delete");
  } else if (code === 0x17) {
    const result = source.pop();
    if (result.operand !== "call" && result.operand !== "delete")
      throw new ScriptStop("unsupported", offset);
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
  } else if (code === 0x1d || code === 0x3c) {
    const value = source.pop();
    const name = bindingName(
      variable(identifier(source.pop(), offset), bindings, offset),
      offset,
    );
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
    source.push(`(${source.pop().text})[${key.text}]`);
  } else if (code === 0x4f) {
    const value = source.pop();
    const key = source.pop();
    source.emit(`(${source.pop().text})[${key.text}] = ${value.text};`);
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

const bindingName = (name: string, offset: number) => {
  if (preloadNames.has(name) || printedNames.has(name))
    throw new ScriptStop("unsupported", offset);
  return name;
};

const functionHeader = (code: number, header: Buffer, offset: number) => {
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
      : bindingName(scriptIdentifier(binding, offset), offset);
  const count = reader.u16(at);
  at += 2;
  const registers = new Map<number, string>();
  const unavailable = new Set<string>();
  const limit = code === 0x8e ? reader.u8(at) : 0;
  const bind = (index: number, param: string) => {
    if (index > limit || registers.has(index))
      throw new ScriptStop("malformed", offset);
    registers.set(index, param);
    unavailable.add(param);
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
  const params: string[] = [];
  for (let i = 0; i < count; i++) {
    const slot = code === 0x8e ? reader.u8(at++) : 0;
    const raw = name();
    const param = bindingName(
      scriptIdentifier(slot && !raw ? `arg${i + 1}` : raw, offset),
      offset,
    );
    if (unavailable.has(param)) throw new ScriptStop("unsupported", offset);
    if (slot) bind(slot, param);
    params.push(param);
  }
  if (at + 2 !== header.length) throw new ScriptStop("malformed", offset);
  const parameters = new Set(params);
  if (parameters.size !== params.length)
    throw new ScriptStop("unsupported", offset);
  return {
    length: reader.u16(at),
    bindings: {
      registers,
      unavailable,
      parameters,
      limit: code === 0x8e ? limit : undefined,
      references: new Set<string>(),
    },
    functionName,
    signature: `function(${params.join(", ")})`,
  };
};

const storeRegister = (
  body: Buffer,
  source: ScriptExpressions,
  bindings: FunctionBindings | undefined,
  unconditional: boolean,
  discard: boolean,
) => {
  const offset = source.offset;
  if (body.length !== 1) throw new ScriptStop("malformed", offset);
  const index = body[0]!;
  if (bindings?.limit === undefined || !index)
    throw new ScriptStop("unsupported", offset);
  if (index > bindings.limit) throw new ScriptStop("malformed", offset);
  const value = source.pop();
  const existing = bindings.registers.get(index);
  const name = existing ?? "register" + index;
  if (!existing) {
    if (
      !unconditional ||
      bindings.parameters.has(name) ||
      bindings.references.has(name)
    )
      throw new ScriptStop("unsupported", offset);
    bindings.registers.set(index, name);
    bindings.unavailable.add(name);
  } else if (preloadNames.has(name))
    throw new ScriptStop("unsupported", offset);
  source.emit((existing ? "" : "var ") + name + " = " + value.text + ";");
  if (!discard) pushOperand(source, name, "reference");
};

const braced = (body: string) =>
  body ? `{\n  ${body.replaceAll("\n", "\n  ")}\n}` : "{}";

interface Block {
  source: string;
  jump?: number;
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
      pool: ScriptValue[],
      kind: "script" | "function" | "branch" | "alternate",
      bindings?: FunctionBindings,
    ): Block => {
      if (depth > 32) throw new ScriptStop("limited", start);
      const source = new ScriptExpressions(budget);
      let cursor = start;
      let testStart = start;
      let testMark = 0;
      let write: VariableWrite | undefined;
      while (cursor < end) {
        const offset = cursor;
        source.offset = offset;
        if (source.stack.length === 0) {
          testStart = offset;
          testMark = source.statements.length;
        }
        const code = reader.u8(cursor++);
        if (code === 0) {
          if (cursor !== end || kind === "branch" || kind === "alternate")
            throw new ScriptStop("malformed", offset);
          return { source: source.finish() };
        }
        if (code === 0x4c && version >= 6) {
          if (source.stack.length !== 1)
            throw new ScriptStop("unsupported", offset);
          const selector = source.pop();
          const result = readAvm1Switch(reader, offset, end, {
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
          });
          source.emit(`switch (${selector.text}) {\n${result.body}\n}`);
          cursor = result.join;
          continue;
        }
        if ((code === 0x3e && bindings) || (code === 0x2a && version >= 7)) {
          if (
            cursor !== end &&
            !(cursor + 1 === end && reader.u8(cursor) === 0)
          )
            throw new ScriptStop("unsupported", offset);
          const keyword = code === 0x2a ? "throw" : "return";
          source.emit(`${keyword} ${source.pop().text};`);
          continue;
        }
        if (version >= 5 && (code === 0x42 || code === 0x43)) {
          const list = literalList(source, code === 0x43 ? version : undefined);
          const text =
            code === 0x42 ? "[" + list + "]" : list ? "{ " + list + " }" : "{}";
          pushOperand(source, text, "constant");
          continue;
        }
        if (code < 0x80) {
          if (
            version < 5 &&
            (code === 0x3a || code === 0x3b || code === 0x50 || code === 0x51)
          )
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
        if (code === 0x87 && version >= 7) {
          const discard = cursor < end && reader.u8(cursor) === 0x17;
          storeRegister(body, source, bindings, kind === "function", discard);
          if (discard) cursor++;
          continue;
        }
        if (code === 0x9b || code === 0x8e) {
          let fn: ReturnType<typeof functionHeader>;
          try {
            fn = functionHeader(code, body, offset);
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
            { ...fn.bindings, parent: bindings },
          );
          const value = `${fn.signature} ${braced(block.source)}`;
          if (fn.functionName === null) source.push(value);
          else
            source.emit(
              `var ${variable(fn.functionName, bindings, offset)} = ${value};`,
            );
          cursor += fn.length;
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
          const arm = (from: number, to: number) =>
            braced(
              translate(from, to, depth + 1, pool, "alternate", bindings)
                .source,
            );
          let text = "try " + arm(cursor, tryEnd);
          if (binding !== undefined) {
            const name = bindingName(
              variable(scriptIdentifier(binding, offset), bindings, offset),
              offset,
            );
            text += ` catch (${name}) ${arm(tryEnd, catchEnd)}`;
          }
          if (hasFinally) text += " finally " + arm(catchEnd, next);
          source.emit(text);
          cursor = next;
          continue;
        }
        if (code === 0x99 || code === 0x9d) {
          if (size !== 2) throw new ScriptStop("malformed", offset);
          const target = cursor + reader.i16(cursor - 2);
          if (code === 0x99) {
            if (kind !== "branch" || cursor !== end)
              throw new ScriptStop("unsupported", offset);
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
          if (target > end) throw new ScriptStop("malformed", offset);
          if (target <= cursor) throw new ScriptStop("unsupported", offset);
          const condition = source.pop();
          if (source.stack.length) throw new ScriptStop("unsupported", offset);
          const skipped = translate(
            cursor,
            target,
            depth + 1,
            pool,
            "branch",
            bindings,
          );
          cursor = target;
          if (skipped.jump === undefined || skipped.jump === testStart) {
            const test = condition.negated ?? `!(${condition.text})`;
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
            if (skipped.jump > end) throw new ScriptStop("malformed", offset);
            const taken = translate(
              target,
              skipped.jump,
              depth + 1,
              pool,
              "alternate",
              bindings,
            );
            source.emit(
              `if (${condition.text}) ${braced(taken.source)} else ${braced(skipped.source)}`,
            );
            cursor = skipped.jump;
          }
          continue;
        }
        if (code === 0x88 && (kind === "branch" || kind === "alternate"))
          throw new ScriptStop("unsupported", offset);
        pool = readOperands(code, body, version, source, pool, bindings);
      }
      if (kind === "script") throw new ScriptStop("malformed", end);
      return { source: source.finish() };
    };
    return translate(0, bytes.length, 0, [], "script").source;
  });

import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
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

interface ScriptValue {
  readonly text: string;
  readonly literal?: string;
  readonly scopeName?: number;
}

export const stringValue = (literal: string): ScriptValue => ({
  text: JSON.stringify(literal)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029"),
  literal,
});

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
    if (value.scopeName !== undefined && !allowScope)
      throw new ScriptStop("unsupported", this.offset);
    return value;
  }

  push(text: string): void {
    this.charge(text);
    this.stack.push({ text });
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
    this.push(`(${this.pop().text} ${op} ${right.text})`);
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

const readOperands = (
  code: number,
  body: Buffer,
  version: number,
  source: ScriptExpressions,
  pool: ScriptValue[],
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
    return stringValue(literal);
  };

  const readValue = () => {
    const kind = data.u8(at++);
    if (kind === 0) {
      const literal = string();
      source.charge(literal.text);
      source.stack.push(literal);
    } else if (kind === 2 || kind === 3) {
      source.push(kind === 2 ? "null" : "undefined");
    } else if (kind === 5) {
      if (at === size) return invalid();
      source.push(data.u8(at++) === 0 ? "false" : "true");
    } else if (kind === 1 || kind === 7) {
      if (size - at < 4) return invalid();
      const value = kind === 1 ? data.f32(at) : data.i32(at);
      source.push(Object.is(value, -0) ? "-0" : String(value));
      at += 4;
    } else if (kind === 6) {
      if (size - at < 8) return invalid();
      const words = Buffer.concat([
        body.subarray(at + 4, at + 8),
        body.subarray(at, at + 4),
      ]);
      const value = new BinaryReader(words, true, "swf").f64(0);
      source.push(Object.is(value, -0) ? "-0" : String(value));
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

  if (code === 0x88) {
    if (size < 2) return invalid();
    const count = data.u16(0);
    at = 2;
    pool = [];
    for (let i = 0; i < count; i++) {
      const value = string();
      source.charge(value.text);
      pool.push(value);
    }
  } else if (code === 0x96) {
    while (at < size) {
      readValue();
    }
  } else throw new ScriptStop("unsupported", offset);
  if (at !== size) return invalid();
  return pool;
};

const readAction = (code: number, source: ScriptExpressions): void => {
  const offset = source.offset;
  const action = timeline.get(code);
  const operator = operators.get(code);
  if (action) source.emit(`${action}();`);
  else if (operator) source.binary(operator);
  else if (code === 0x26) source.emit(`trace(${source.pop().text});`);
  else if (code === 0x12) source.push(`!(${source.pop().text})`);
  else if (code === 0x1c) source.push(identifier(source.pop(), offset));
  else if (code === 0x1d || code === 0x3c) {
    const value = source.pop();
    const name = identifier(source.pop(), offset);
    source.emit(`${code === 0x3c ? "var " : ""}${name} = ${value.text};`);
  } else if (code === 0x4e) {
    const key = source.pop();
    source.push(`(${source.pop().text})[${key.text}]`);
  } else if (code === 0x4f) {
    const value = source.pop();
    const key = source.pop();
    source.emit(`(${source.pop().text})[${key.text}] = ${value.text};`);
  } else throw new ScriptStop("unsupported", offset);
};

export const inferAvm1 = (
  bytes: Buffer,
  version: number,
  budget: Budget,
): SwfScriptSource =>
  inferScript(bytes, budget, (reader) => {
    const source = new ScriptExpressions(budget);
    let pool: ScriptValue[] = [];
    let cursor = 0;
    while (cursor < bytes.length) {
      const offset = cursor;
      source.offset = offset;
      const code = reader.u8(cursor++);
      if (code === 0) {
        if (cursor !== bytes.length) throw new ScriptStop("malformed", offset);
        return source.finish();
      }

      if (code >= 0x80) {
        const size = reader.u16(cursor);
        cursor += 2;
        const body = reader.range(cursor, size, "action");
        pool = readOperands(code, body, version, source, pool);
        cursor += size;
        continue;
      }

      readAction(code, source);
    }
    throw new ScriptStop("malformed", cursor);
  });

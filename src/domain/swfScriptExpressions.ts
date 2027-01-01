import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import { jsonStringCharacterByteLength } from "./jsonStringByteLength.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";

export type ScriptFailure = Exclude<SwfScriptSource, { status: "inferred" }>;

export class ScriptStop extends Error {
  constructor(
    readonly status: ScriptFailure["status"],
    readonly offset: number,
  ) {
    super(status);
  }
}

export const readScript = <T>(
  bytes: Buffer,
  budget: Budget,
  decode: (reader: BinaryReader) => T,
): T | ScriptFailure => {
  if (!budget.tryCharge(bytes.length)) return { status: "limited", offset: 0 };
  try {
    return decode(new BinaryReader(bytes, true, "swf"));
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

export const inferScript = (
  bytes: Buffer,
  budget: Budget,
  translate: (reader: BinaryReader) => string,
): SwfScriptSource =>
  readScript(bytes, budget, (reader) => ({
    status: "inferred" as const,
    source: translate(reader),
  }));

export type Avm1Operand =
  | "constant"
  | "undefined"
  | "reference"
  | { readonly timeline: boolean; readonly discardable: boolean }
  | "call"
  | "delete"
  | number;

export interface ScriptValue {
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
    | "delete"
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

export const isScriptKeyword = (name: string) =>
  /^(?:abstract|as|boolean|break|byte|case|cast|catch|char|class|const|continue|debugger|default|delete|do|double|dynamic|each|else|enum|export|extends|false|final|finally|float|for|function|get|goto|if|implements|import|in|include|instanceof|int|interface|internal|is|long|namespace|native|new|null|override|package|private|protected|public|return|set|short|static|super|switch|synchronized|this|throw|throws|to|transient|true|try|typeof|use|var|virtual|void|volatile|while|with|yield)$/u.test(
    name,
  );

export const isScriptIdentifierName = (name: string) =>
  /^[A-Za-z_$][\w$]*$/u.test(name);

export const scriptIdentifier = (
  name: string | undefined,
  offset: number,
): string => {
  if (
    name === undefined ||
    !isScriptIdentifierName(name) ||
    isScriptKeyword(name)
  )
    throw new ScriptStop("unsupported", offset);
  return name;
};

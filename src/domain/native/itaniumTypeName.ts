import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import {
  BUILTINS,
  FLOAT_HEX_DIGITS,
  LITERAL_SUFFIXES,
  OPERATORS,
  POINTERS,
  QUALIFIERS,
  STANDARD,
} from "./itaniumEncoding.js";

const MAXIMUM_NAME_CHARACTERS = 4096;
const SEPARATOR = ", ";
const MAXIMUM_NESTING = 64;
const MAXIMUM_STEPS = 65_536;

interface TypeText {
  readonly before: string;
  readonly after: string;
  readonly component?: string;
}

type TemplateArgument = TypeText | { readonly pack: readonly TypeText[] };

type TemplateScope =
  | {
      readonly kind: "function";
      readonly templateArguments: readonly TemplateArgument[];
    }
  | { readonly kind: "lambda" };

interface Substitution {
  readonly text: TypeText;
  readonly dependsOn: TemplateScope | null;
  readonly encodedAt: EncodedType | null;
  readonly isPack: boolean;
}

interface EncodedType {
  readonly start: number;
  readonly substitutions: number;
}

interface TypeReading {
  readonly type: TypeText;
  readonly isCandidate: boolean;
}

interface NameText {
  readonly text: string;
  readonly functionQualifiers: string;
  readonly templateArguments: readonly TemplateArgument[] | null;
  readonly returnsValue: boolean;
}

interface NamePlace {
  readonly enclosing: string;
  readonly isFunction: boolean;
}

class UnreadableName extends Error {}

const TYPE_PLACE: NamePlace = { enclosing: "", isFunction: false };

const candidate = (type: TypeText): TypeReading => ({
  type,
  isCandidate: true,
});
const plain = (before: string): TypeText => ({ before, after: "" });
const joined = ({ before, after }: TypeText): string => before + after;
const named = (before: string, component: string): TypeText => ({
  before,
  after: "",
  component,
});
const argumentTexts = (list: readonly TemplateArgument[]): string =>
  list
    .flatMap((argument) => ("pack" in argument ? argument.pack : [argument]))
    .map(joined)
    .join(SEPARATOR);

const floatText = (digits: string): string => {
  const reader = new BinaryReader(Buffer.from(digits, "hex"), false, "itanium");
  const isSingle = digits.length === FLOAT_HEX_DIGITS["float"];
  const value = isSingle ? reader.f32(0) : reader.f64(0);
  if (!Number.isFinite(value)) return `[${digits}]`;
  if (Object.is(value, -0)) return "-0";
  if (!isSingle) return String(value);
  for (let precision = 1; precision < 9; precision += 1) {
    const rounded = Number(value.toPrecision(precision));
    if (Math.fround(rounded) === value) return String(rounded);
  }
  return String(Number(value.toPrecision(9)));
};

class ItaniumTypeNameReader {
  // not-an-allowance: read cursor into the encoded name
  #position = 0;
  readonly #nesting = new Budget(MAXIMUM_NESTING);
  readonly #steps = new Budget(MAXIMUM_STEPS);
  // not-an-allowance: detects names that depend on a template parameter
  #parameterReads = 0;
  #substitutions: Substitution[] = [];
  #scope: TemplateScope | null = null;
  #packIndex: number | null = null;
  #packLength: number | null = null;

  constructor(readonly text: string) {}

  read(): string | null {
    try {
      const name = this.#name(TYPE_PLACE).text;
      return this.#position === this.text.length ? this.#bounded(name) : null;
    } catch (cause) {
      if (cause instanceof UnreadableName) return null;
      throw cause;
    }
  }

  #fail(): never {
    throw new UnreadableName(this.text);
  }

  #take(prefix: string): boolean {
    if (!this.text.startsWith(prefix, this.#position)) return false;
    this.#position += prefix.length;
    return true;
  }

  #oneOf(table: Readonly<Record<string, string>>): string | undefined {
    for (const length of [2, 1]) {
      const key = this.text.slice(this.#position, this.#position + length);
      if (key.length === length && Object.hasOwn(table, key)) {
        this.#position += length;
        return table[key];
      }
    }
    return undefined;
  }

  #match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.#position;
    const found = pattern.exec(this.text)?.[0];
    if (found === undefined) return undefined;
    this.#position += found.length;
    return found;
  }

  #nested<Value>(read: () => Value): Value {
    this.#nesting.charge(1, () => new UnreadableName(this.text));
    this.#steps.charge(1, () => new UnreadableName(this.text));
    const value = read();
    this.#nesting.refund(1);
    return value;
  }

  #bounded(text: string): string {
    return text.length > MAXIMUM_NAME_CHARACTERS ? this.#fail() : text;
  }

  #remember(
    text: TypeText,
    parameterReads: number,
    encodedAt: EncodedType | null = null,
    isPack = false,
  ): void {
    this.#substitutions.push({
      text,
      dependsOn: this.#parameterReads === parameterReads ? null : this.#scope,
      encodedAt,
      isPack,
    });
  }

  #identifier(): string {
    const digits = this.#match(/[1-9][0-9]{0,4}/uy) ?? this.#fail();
    const end = this.#position + Number(digits);
    if (end > this.text.length) this.#fail();
    const identifier = this.text.slice(this.#position, end);
    this.#position = end;
    return identifier;
  }

  #sourceName(): string {
    if (/L[1-9]/uy.test(this.text.slice(this.#position, this.#position + 2)))
      this.#position += 1;
    const name = this.#identifier();
    return (
      (/^_GLOBAL_[_.$]N/u.test(name) ? "(anonymous namespace)" : name) +
      this.#abiTags()
    );
  }

  #abiTags(): string {
    let tags = "";
    while (this.#take("B")) tags += `[abi:${this.#identifier()}]`;
    return tags;
  }

  #ordinal(): number {
    const encoded = this.#match(/[0-9]{0,9}_/uy) ?? this.#fail();
    return encoded === "_" ? 1 : Number(encoded.slice(0, -1)) + 2;
  }

  #unnamedType(): string | undefined {
    if (this.#take("Ut")) return `{unnamed type#${String(this.#ordinal())}}`;
    if (!this.#take("Ul")) return undefined;
    const parameters = this.#within({ kind: "lambda" }, () =>
      this.#parameters(),
    );
    if (!this.#take("E")) this.#fail();
    return this.#bounded(`{lambda(${parameters})#${String(this.#ordinal())}}`);
  }

  #within<Value>(scope: TemplateScope | null, read: () => Value): Value {
    const outer = this.#scope;
    this.#scope = scope;
    const value = read();
    this.#scope = outer;
    return value;
  }

  #functionComponent(
    owner: string | undefined,
  ): { readonly text: string; readonly returnsValue: boolean } | undefined {
    const special = this.#match(/C[1-5]|D[0-5]/uy);
    if (special !== undefined) {
      if (owner === undefined) this.#fail();
      const text = `${special.startsWith("D") ? "~" : ""}${owner}`;
      return { text: text + this.#abiTags(), returnsValue: false };
    }
    if (this.#take("cv"))
      return {
        text: `operator ${joined(this.#type())}`,
        returnsValue: false,
      };
    if (this.#take("li"))
      return { text: `operator"" ${this.#sourceName()}`, returnsValue: true };
    const operator = this.#oneOf(OPERATORS);
    return operator === undefined
      ? undefined
      : { text: `operator${operator}${this.#abiTags()}`, returnsValue: true };
  }

  #substitution(): TypeText | undefined {
    const standard = this.#oneOf(STANDARD);
    if (standard !== undefined) return plain(standard);
    const entry = this.#referencedEntry();
    if (entry === undefined) return undefined;
    if (entry.isPack) this.#fail();
    if (entry.dependsOn === null) return entry.text;
    this.#parameterReads += 1;
    return entry.dependsOn === this.#scope && this.#packIndex === null
      ? entry.text
      : this.#reread(entry, () => this.#type());
  }

  #referencedEntry(): Substitution | undefined {
    const encoded = this.#match(/S[0-9A-Z]*_/uy);
    if (encoded === undefined) return undefined;
    const digits = encoded.slice(1, -1);
    const index = digits === "" ? 0 : Number.parseInt(digits, 36) + 1;
    return this.#substitutions[index] ?? this.#fail();
  }

  #reread<Value>({ encodedAt }: Substitution, read: () => Value): Value {
    if (encodedAt === null) this.#fail();
    const position = this.#position;
    const substitutions = this.#substitutions;
    this.#position = encodedAt.start;
    this.#substitutions = substitutions.slice(0, encodedAt.substitutions);
    const value = this.#nested(read);
    this.#position = position;
    this.#substitutions = substitutions;
    return value;
  }

  #name(place: NamePlace): NameText {
    return this.#nested(() => {
      const parameterReads = this.#parameterReads;
      if (this.#take("N")) return this.#nestedName(place);
      if (this.#take("Z")) return this.#localName(place);
      const isStandard = this.#take("St");
      const substituted = isStandard ? undefined : this.#substitution();
      const special =
        place.isFunction && substituted === undefined
          ? this.#functionComponent(undefined)
          : undefined;
      const component =
        substituted?.component ??
        special?.text ??
        this.#unnamedTypeOrSource(substituted);
      const text =
        substituted === undefined
          ? `${place.enclosing}${isStandard ? "std::" : ""}${component}`
          : joined(substituted);
      const returnsValue = special?.returnsValue ?? true;
      if (this.text[this.#position] !== "I")
        return {
          text,
          functionQualifiers: "",
          templateArguments: null,
          returnsValue,
        };
      if (substituted === undefined)
        this.#remember(named(text, component), parameterReads);
      const templateArguments = this.#templateArguments();
      return {
        text: this.#bounded(`${text}<${argumentTexts(templateArguments)}>`),
        functionQualifiers: "",
        templateArguments,
        returnsValue,
      };
    });
  }

  #unnamedTypeOrSource(substituted: TypeText | undefined): string {
    if (substituted !== undefined) return joined(substituted);
    return this.#unnamedType() ?? this.#sourceName();
  }

  #localName(place: NamePlace): NameText {
    const enclosing = this.#functionEncoding();
    if (!this.#take("E")) this.#fail();
    const argument = this.#take("d")
      ? `{default arg#${String(this.#ordinal())}}::`
      : "";
    const name = this.#name({
      enclosing: this.#bounded(`${place.enclosing}${enclosing}::${argument}`),
      isFunction: place.isFunction,
    });
    this.#match(/__[0-9]+_|_[0-9]/uy);
    return name;
  }

  #functionEncoding(): string {
    return this.#within(null, () => {
      const name = this.#name({ enclosing: "", isFunction: true });
      if (this.text[this.#position] === "E") return name.text;
      const { templateArguments } = name;
      this.#scope =
        templateArguments === null
          ? null
          : { kind: "function", templateArguments };
      if (templateArguments !== null && name.returnsValue) this.#type();
      const parameters = this.#parameters();
      return `${name.text}(${parameters})${name.functionQualifiers}`;
    });
  }

  #parameters(): string {
    const parameters: string[] = [];
    let characters = -SEPARATOR.length;
    while (!/^(?:$|E|[RO]E)/u.test(this.#rest(2))) {
      for (const parameter of this.#types()) {
        const text = joined(parameter);
        characters += text.length + SEPARATOR.length;
        if (characters > MAXIMUM_NAME_CHARACTERS) this.#fail();
        parameters.push(text);
      }
    }
    return parameters.length === 1 && parameters[0] === "void"
      ? ""
      : parameters.join(SEPARATOR);
  }

  #rest(length: number): string {
    return this.text.slice(this.#position, this.#position + length);
  }

  #types(): readonly TypeText[] {
    if (this.#rest(2) === "Dp") return this.#packExpansion();
    const start = this.#position;
    const entry = this.#referencedEntry();
    if (entry?.isPack === true) {
      this.#parameterReads += 1;
      return this.#reread(entry, () => this.#packExpansion());
    }
    this.#position = start;
    return [this.#type()];
  }

  #packExpansion(): readonly TypeText[] {
    if (this.#packIndex !== null) this.#fail();
    const encodedAt = {
      start: this.#position,
      substitutions: this.#substitutions.length,
    };
    const parameterReads = this.#parameterReads;
    const expanded =
      this.#scope?.kind === "lambda"
        ? [this.#lambdaPack()]
        : this.#expandedPack(encodedAt);
    this.#remember(plain(""), parameterReads, encodedAt, true);
    return expanded;
  }

  #lambdaPack(): TypeText {
    this.#take("Dp");
    return plain(this.#bounded(`${joined(this.#type())}...`));
  }

  #expandedPack({ start, substitutions }: EncodedType): readonly TypeText[] {
    const expanded: TypeText[] = [];
    let characters = -SEPARATOR.length;
    this.#packLength = null;
    for (let index = 0; ; index += 1) {
      this.#position = start;
      this.#substitutions.length = substitutions;
      this.#take("Dp");
      this.#packIndex = index;
      const element = this.#type();
      const length: number = this.#packLength ?? this.#fail();
      characters += joined(element).length + SEPARATOR.length;
      if (characters > MAXIMUM_NAME_CHARACTERS) this.#fail();
      if (index < length) expanded.push(element);
      if (index + 1 >= length) break;
    }
    this.#packIndex = null;
    return expanded;
  }

  #templateParameter(): TypeText {
    const index = this.#ordinal() - 1;
    this.#parameterReads += 1;
    if (this.#scope?.kind === "lambda")
      return plain(`auto:${String(index + 1)}`);
    const argument = this.#scope?.templateArguments[index] ?? this.#fail();
    if (!("pack" in argument)) return argument;
    if (this.#packIndex === null) this.#fail();
    const { length } = argument.pack;
    if (this.#packLength !== null && this.#packLength !== length) this.#fail();
    this.#packLength = length;
    return argument.pack[this.#packIndex] ?? plain("");
  }

  #nestedName({ enclosing, isFunction }: NamePlace): NameText {
    const functionQualifiers = isFunction ? this.#functionQualifiers() : "";
    let prefix = "";
    let component: string | undefined;
    let templateArguments: readonly TemplateArgument[] | null = null;
    let returnsValue = true;
    const parameterReads = this.#parameterReads;
    while (!this.#take("E")) {
      if (this.text[this.#position] === "I") {
        if (prefix === "") this.#fail();
        templateArguments = this.#templateArguments();
        prefix += `<${argumentTexts(templateArguments)}>`;
      } else if (prefix === "" && this.#take("St")) {
        prefix = "std";
        continue;
      } else if (prefix === "" && this.text[this.#position] === "T") {
        prefix = joined(this.#type());
        continue;
      } else {
        const substituted = prefix === "" ? this.#substitution() : undefined;
        if (substituted !== undefined) {
          prefix = joined(substituted);
          component = substituted.component;
          continue;
        }
        const special = isFunction
          ? this.#functionComponent(component)
          : undefined;
        component = special?.text ?? this.#unnamedTypeOrSource(undefined);
        returnsValue = special?.returnsValue ?? true;
        templateArguments = null;
        prefix = `${prefix === "" ? enclosing : `${prefix}::`}${component}`;
      }
      this.#take("M");
      this.#remember(
        named(this.#bounded(prefix), component ?? prefix),
        parameterReads,
      );
    }
    if (prefix === "") this.#fail();
    this.#substitutions.pop();
    return {
      text: prefix,
      functionQualifiers,
      templateArguments,
      returnsValue,
    };
  }

  #functionQualifiers(): string {
    const qualifiers = this.#cvText(this.#match(/[rVK]+/uy) ?? "");
    return `${qualifiers}${this.#referenceQualifier()}`;
  }

  #referenceQualifier(): string {
    const reference = this.#match(/[RO]/uy);
    return reference === undefined ? "" : ` ${POINTERS[reference]!}`;
  }

  #cvText(letters: string): string {
    return [...letters]
      .reverse()
      .map((letter) => QUALIFIERS[letter]!)
      .join("");
  }

  #templateArguments(): readonly TemplateArgument[] {
    if (!this.#take("I")) this.#fail();
    return this.#argumentList();
  }

  #argumentList(): TemplateArgument[] {
    const list: TemplateArgument[] = [];
    let characters = -SEPARATOR.length;
    while (!this.#take("E")) {
      const argument = this.#templateArgument();
      characters += argumentTexts([argument]).length + SEPARATOR.length;
      if (characters > MAXIMUM_NAME_CHARACTERS) this.#fail();
      list.push(argument);
    }
    return list;
  }

  #templateArgument(): TemplateArgument {
    if (this.#take("J"))
      return {
        pack: this.#nested(() =>
          this.#argumentList().flatMap((argument) =>
            "pack" in argument ? argument.pack : [argument],
          ),
        ),
      };
    if (this.#take("L")) return plain(this.#literal());
    const types = this.#types();
    return types.length === 1 ? types[0]! : { pack: types };
  }

  #literal(): string {
    if (this.text[this.#position] === "_") this.#fail();
    const type = joined(this.#type());
    if (Object.hasOwn(FLOAT_HEX_DIGITS, type)) {
      const digits = this.#match(/[0-9a-f]+(?=E)/uy);
      if (digits === undefined || digits.length !== FLOAT_HEX_DIGITS[type])
        this.#fail();
      if (!this.#take("E")) this.#fail();
      return `(${type})${floatText(digits)}`;
    }
    if (type === "long double" || type === "__float128") this.#fail();
    const value = this.#match(/n?[0-9]+/uy) ?? this.#fail();
    if (!this.#take("E")) this.#fail();
    const number = value.replace("n", "-");
    if (type === "bool" && /^[01]$/u.test(number))
      return number === "1" ? "true" : "false";
    return Object.hasOwn(LITERAL_SUFFIXES, type)
      ? `${number}${LITERAL_SUFFIXES[type]!}`
      : `(${type})${number}`;
  }

  #type(): TypeText {
    return this.#nested(() => {
      const encodedAt = {
        start: this.#position,
        substitutions: this.#substitutions.length,
      };
      const parameterReads = this.#parameterReads;
      const { type, isCandidate } = this.#typeReading();
      if (isCandidate) this.#remember(type, parameterReads, encodedAt);
      return type;
    });
  }

  #typeReading(): TypeReading {
    const qualifiers = this.#cvText(this.#match(/[rVK]+/uy) ?? "");
    const isNoexcept = this.#rest(3) === "DoF" && this.#take("Do");
    if (this.#take("F"))
      return candidate(this.#functionType(qualifiers, isNoexcept));
    if (qualifiers !== "") {
      const { before, after } = this.#type();
      return candidate({ before: before + qualifiers, after });
    }
    if (this.#take("T")) return candidate(this.#templateParameter());
    const pointer = this.#oneOf(POINTERS);
    if (pointer !== undefined) return candidate(this.#pointer(pointer));
    if (this.#take("M")) {
      const owner = joined(this.#type());
      return candidate(this.#pointer(`${owner}::*`));
    }
    if (this.#take("A")) {
      const size = this.#arraySize();
      const { before, after } = this.#type();
      return candidate({
        before,
        after: this.#bounded(` [${size}]${after.trimStart()}`),
      });
    }
    const builtin = this.#oneOf(BUILTINS);
    if (builtin !== undefined)
      return { type: plain(builtin), isCandidate: false };
    const start = this.#position;
    const name = plain(this.#name(TYPE_PLACE).text);
    return /^S(?:[a-z]|[0-9A-Z]*_)$/u.test(
      this.text.slice(start, this.#position),
    )
      ? { type: this.#aliased(start) ?? name, isCandidate: false }
      : candidate(name);
  }

  #arraySize(): string {
    const size = this.#take("T")
      ? joined(this.#templateParameter())
      : (this.#match(/[0-9]*/uy) ?? "");
    return this.#take("_") ? size : this.#fail();
  }

  #aliased(start: number): TypeText | undefined {
    const end = this.#position;
    this.#position = start;
    const type = this.#substitution();
    this.#position = end;
    return type;
  }

  #pointer(symbol: string): TypeText {
    const { before, after } = this.#type();
    if (after === "") {
      const reference = /&&?$/u.exec(before)?.[0];
      if (reference !== undefined && symbol.startsWith("&"))
        return plain(
          before.slice(0, -reference.length) +
            (reference === "&&" && symbol === "&&" ? "&&" : "&"),
        );
      return plain(
        this.#bounded(
          symbol.endsWith("::*") ? `${before} ${symbol}` : before + symbol,
        ),
      );
    }
    return after.startsWith(")")
      ? { before: this.#bounded(before + symbol), after }
      : {
          before: this.#bounded(
            `${before.endsWith(" ") ? before : `${before} `}(${symbol}`,
          ),
          after: `)${after}`,
        };
  }

  #functionType(qualifiers: string, isNoexcept: boolean): TypeText {
    if (this.#take("Y")) this.#fail();
    const result = this.#type();
    const list = this.#parameters();
    const suffix = `${qualifiers}${this.#referenceQualifier()}${isNoexcept ? " noexcept" : ""}`;
    if (!this.#take("E")) this.#fail();
    return {
      before: `${result.before} `,
      after: this.#bounded(`(${list})${suffix}${result.after}`),
    };
  }
}

export const readItaniumTypeName = (encoded: string): string | null =>
  new ItaniumTypeNameReader(encoded.replace(/^\*/u, "")).read();

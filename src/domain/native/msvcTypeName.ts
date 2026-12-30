import { Budget } from "../budget.js";

const MAXIMUM_NAME_CHARACTERS = 4096;
const MAXIMUM_NESTING = 64;
const MAXIMUM_BACK_REFERENCES = 10;

const PRIMITIVES: Readonly<Record<string, string>> = {
  X: "void",
  D: "char",
  C: "signed char",
  E: "unsigned char",
  F: "short",
  G: "unsigned short",
  H: "int",
  I: "unsigned int",
  J: "long",
  K: "unsigned long",
  M: "float",
  N: "double",
  O: "long double",
  _N: "bool",
  _J: "__int64",
  _K: "unsigned __int64",
  _W: "wchar_t",
  _Q: "char8_t",
  _S: "char16_t",
  _U: "char32_t",
};

const TAGS: Readonly<Record<string, string>> = {
  T: "union",
  U: "struct",
  V: "class",
  W4: "enum",
};

const CALLING_CONVENTIONS: Readonly<Record<string, string>> = {
  A: "__cdecl",
  C: "__pascal",
  E: "__thiscall",
  G: "__stdcall",
  I: "__fastcall",
  M: "__clrcall",
  O: "__eabi",
  Q: "__vectorcall",
};

const POINTERS: Readonly<Record<string, readonly [string, string]>> = {
  P: ["*", ""],
  Q: ["*", "const"],
  R: ["*", "volatile"],
  S: ["*", "const volatile"],
  A: ["&", ""],
  $$Q: ["&&", ""],
};

const QUALIFIERS: Readonly<Record<string, readonly string[]>> = {
  A: [],
  B: ["const"],
  C: ["volatile"],
  D: ["const", "volatile"],
};

interface TypeText {
  readonly before: string;
  readonly after: string;
}

interface References {
  readonly names: Map<string, string>;
  readonly parameters: TypeText[];
}

class UnreadableName extends Error {}

const references = (): References => ({ names: new Map(), parameters: [] });

const spaced = (text: string): string =>
  /[*&]$/u.test(text) ? text : `${text} `;

const joined = ({ before, after }: TypeText): string => before + after;

class MsvcTypeNameReader {
  // not-an-allowance: read cursor into the encoded name
  #position = 0;
  readonly #nesting = new Budget(MAXIMUM_NESTING);
  #references = references();

  constructor(readonly text: string) {}

  read(): { readonly tag: string; readonly name: string } | null {
    try {
      const tag = this.#oneOf(TAGS);
      const name = this.#qualifiedName();
      return tag === undefined || this.#position !== this.text.length
        ? null
        : { tag, name };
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

  #oneOf<Value>(table: Readonly<Record<string, Value>>): Value | undefined {
    for (const length of [3, 2, 1]) {
      const key = this.text.substr(this.#position, length);
      if (key.length === length && Object.hasOwn(table, key)) {
        this.#position += length;
        return table[key];
      }
    }
    return undefined;
  }

  #digit(): number | undefined {
    const digit = this.text.charCodeAt(this.#position) - 0x30;
    if (!(digit >= 0 && digit <= 9)) return undefined;
    this.#position++;
    return digit;
  }

  #nested<Value>(read: () => Value): Value {
    this.#nesting.charge(1, () => new UnreadableName(this.text));
    const value = read();
    this.#nesting.refund(1);
    return value;
  }

  #bounded(text: string): string {
    return text.length > MAXIMUM_NAME_CHARACTERS ? this.#fail() : text;
  }

  #remember(encoded: string, name = encoded): string {
    const { names } = this.#references;
    if (names.size < MAXIMUM_BACK_REFERENCES && !names.has(encoded))
      names.set(encoded, name);
    return name;
  }

  #until(end: string): string {
    const stop = this.text.indexOf(end, this.#position);
    if (stop <= this.#position) return this.#fail();
    const part = this.text.slice(this.#position, stop);
    this.#position = stop + end.length;
    return part;
  }

  #namePart(): string {
    const reference = this.#digit();
    if (reference !== undefined)
      return [...this.#references.names.values()][reference] ?? this.#fail();
    if (this.#take("?$")) return this.#remember(this.#template());
    if (this.#take("?A"))
      return this.#remember(`?A${this.#until("@")}`, "`anonymous namespace'");
    if (this.text[this.#position] === "?") return this.#fail();
    return this.#remember(this.#until("@"));
  }

  #qualifiedName(): string {
    return this.#nested(() => {
      const parts = [this.#namePart()];
      while (!this.#take("@")) parts.unshift(this.#namePart());
      return this.#bounded(parts.join("::"));
    });
  }

  #template(): string {
    const outer = this.#references;
    this.#references = references();
    const name = this.#remember(this.#until("@"));
    const parameters: string[] = [];
    while (!this.#take("@")) {
      const parameter = this.#templateParameter();
      if (parameter !== undefined) parameters.push(parameter);
    }
    this.#references = outer;
    return this.#bounded(`${name}<${parameters.join(", ")}>`);
  }

  #templateParameter(): string | undefined {
    if (this.#take("$$$V") || this.#take("$$V") || this.#take("$$Z"))
      return undefined;
    if (this.#take("$0")) return this.#integer();
    if (this.#take("$$Y")) return this.#qualifiedName();
    if (this.#take("$$T")) return "std::nullptr_t";
    return joined(this.#type());
  }

  #integer(): string {
    const sign = this.#take("?") ? "-" : "";
    const digit = this.#digit();
    if (digit !== undefined) return `${sign}${String(digit + 1)}`;
    const digits = this.#until("@");
    if (!/^[A-P]{1,16}$/u.test(digits)) this.#fail();
    const value = [...digits].reduce(
      (total, letter) => total * 16n + BigInt(letter.charCodeAt(0) - 0x41),
      0n,
    );
    return `${sign}${String(value)}`;
  }

  #type(): TypeText {
    return this.#nested(() => {
      const reference = this.#digit();
      if (reference !== undefined)
        return this.#references.parameters[reference] ?? this.#fail();
      if (this.#take("$$A6")) return this.#functionType("");
      if (this.#take("$$B")) return this.#type();
      if (this.#take("$$C")) return this.#qualified();
      if (this.#take("?")) return this.#qualified();
      const tag = this.#oneOf(TAGS);
      if (tag !== undefined)
        return { before: `${tag} ${this.#qualifiedName()}`, after: "" };
      const pointer = this.#oneOf(POINTERS);
      if (pointer !== undefined) return this.#pointer(...pointer);
      if (this.#take("Y")) return this.#array();
      const primitive = this.#oneOf(PRIMITIVES);
      return primitive === undefined
        ? this.#fail()
        : { before: primitive, after: "" };
    });
  }

  #qualified(): TypeText {
    const qualifier = this.#oneOf(QUALIFIERS) ?? this.#fail();
    const { before, after } = this.#type();
    const held = /(?:\b(?:const|volatile) ?)*$/u.exec(before)?.[0] ?? "";
    const added = qualifier.filter((word) => !held.includes(word)).join(" ");
    return { before: added === "" ? before : spaced(before) + added, after };
  }

  #pointer(symbol: string, qualifier: string): TypeText {
    if (this.#take("6")) return this.#functionType(symbol + qualifier);
    this.#take("E");
    const { before, after } = this.#qualified();
    const declarator = symbol + qualifier;
    return after === "" || after.startsWith(")")
      ? { before: this.#bounded(spaced(before) + declarator), after }
      : {
          before: this.#bounded(`${spaced(before)}(${declarator}`),
          after: `)${after}`,
        };
  }

  #array(): TypeText {
    const dimensions = Number(this.#integer());
    if (!(dimensions > 0 && dimensions <= MAXIMUM_NESTING)) this.#fail();
    let sizes = "";
    for (let index = 0; index < dimensions; index++) {
      const size = this.#integer();
      sizes += size === "0" ? "[]" : `[${size}]`;
    }
    const { before, after } = this.#type();
    return { before, after: this.#bounded(sizes + after) };
  }

  #functionType(pointer: string): TypeText {
    const convention = this.#oneOf(CALLING_CONVENTIONS) ?? this.#fail();
    const result = this.#type();
    const parameters = this.#parameters();
    const noexcept = this.#take("_E") ? " noexcept" : "";
    if (noexcept === "" && !this.#take("Z")) this.#fail();
    const after = `(${parameters})${noexcept}${result.after}`;
    return pointer === ""
      ? {
          before: `${result.before} ${convention}`,
          after: this.#bounded(after),
        }
      : {
          before: `${result.before} (${convention} ${pointer}`,
          after: this.#bounded(`)${after}`),
        };
  }

  #parameters(): string {
    if (this.#take("X")) return "void";
    const parameters: string[] = [];
    while (!this.#take("@")) {
      if (this.#take("Z")) {
        parameters.push("...");
        break;
      }
      const start = this.#position;
      const type = this.#type();
      parameters.push(joined(type));
      const seen = this.#references.parameters;
      if (this.#position - start > 1 && seen.length < MAXIMUM_BACK_REFERENCES)
        seen.push(type);
    }
    return parameters.length === 0 ? this.#fail() : parameters.join(", ");
  }
}

export const readMsvcTypeName = (
  descriptor: string,
): { readonly tag: string; readonly name: string } | null =>
  descriptor.startsWith(".?A")
    ? new MsvcTypeNameReader(descriptor.slice(3)).read()
    : null;

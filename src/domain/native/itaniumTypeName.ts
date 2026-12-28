import { Budget } from "../budget.js";

const MAXIMUM_NAME_CHARACTERS = 4096;
const MAXIMUM_NESTING = 64;

const BUILTINS: Readonly<Record<string, string>> = {
  v: "void",
  w: "wchar_t",
  b: "bool",
  c: "char",
  a: "signed char",
  h: "unsigned char",
  s: "short",
  t: "unsigned short",
  i: "int",
  j: "unsigned int",
  l: "long",
  m: "unsigned long",
  x: "long long",
  y: "unsigned long long",
  n: "__int128",
  o: "unsigned __int128",
  f: "float",
  d: "double",
  e: "long double",
  g: "__float128",
  z: "...",
  Dn: "std::nullptr_t",
  Di: "char32_t",
  Ds: "char16_t",
  Du: "char8_t",
  Da: "auto",
  Dh: "half",
};

const STANDARD: Readonly<Record<string, string>> = {
  Sa: "std::allocator",
  Sb: "std::basic_string",
  Ss: "std::string",
  Si: "std::istream",
  So: "std::ostream",
  Sd: "std::iostream",
};

const POINTERS: Readonly<Record<string, string>> = { P: "*", R: "&", O: "&&" };

const QUALIFIERS: Readonly<Record<string, string>> = {
  r: " restrict",
  V: " volatile",
  K: " const",
};

const LITERAL_SUFFIXES: Readonly<Record<string, string>> = {
  int: "",
  "unsigned int": "u",
  long: "l",
  "unsigned long": "ul",
  "long long": "ll",
  "unsigned long long": "ull",
};

interface TypeText {
  readonly before: string;
  readonly after: string;
}

class UnreadableName extends Error {}

const plain = (before: string): TypeText => ({ before, after: "" });
const joined = ({ before, after }: TypeText): string => before + after;

class ItaniumTypeNameReader {
  // not-an-allowance: read cursor into the encoded name
  #position = 0;
  readonly #nesting = new Budget(MAXIMUM_NESTING);
  readonly #substitutions: TypeText[] = [];

  constructor(readonly text: string) {}

  read(): string | null {
    try {
      const name = this.#name();
      return this.#position === this.text.length ? name : null;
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
    const value = read();
    this.#nesting.refund(1);
    return value;
  }

  #bounded(text: string): string {
    return text.length > MAXIMUM_NAME_CHARACTERS ? this.#fail() : text;
  }

  #substitutable(type: TypeText): TypeText {
    this.#substitutions.push(type);
    return type;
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
    let name = this.#identifier();
    if (/^_GLOBAL_[_.$]N/u.test(name)) name = "(anonymous namespace)";
    while (this.#take("B")) name += `[abi:${this.#identifier()}]`;
    return name;
  }

  #substitution(): TypeText | undefined {
    const standard = this.#oneOf(STANDARD);
    if (standard !== undefined) return plain(standard);
    const encoded = this.#match(/S[0-9A-Z]*_/uy);
    if (encoded === undefined) return undefined;
    const digits = encoded.slice(1, -1);
    const index = digits === "" ? 0 : Number.parseInt(digits, 36) + 1;
    return this.#substitutions[index] ?? this.#fail();
  }

  #name(): string {
    return this.#nested(() => {
      if (this.#take("N")) return this.#nestedName();
      const substituted = this.#take("St") ? undefined : this.#substitution();
      const standard = this.text.slice(this.#position - 2, this.#position);
      const name =
        substituted === undefined
          ? `${standard === "St" ? "std::" : ""}${this.#sourceName()}`
          : joined(substituted);
      if (this.text[this.#position] !== "I") return name;
      if (substituted === undefined) this.#substitutable(plain(name));
      return this.#bounded(name + this.#templateArguments());
    });
  }

  #nestedName(): string {
    let prefix = "";
    while (!this.#take("E")) {
      if (this.text[this.#position] === "I") {
        if (prefix === "") this.#fail();
        prefix += this.#templateArguments();
      } else if (prefix === "" && this.#take("St")) {
        prefix = "std";
        continue;
      } else {
        const substituted = prefix === "" ? this.#substitution() : undefined;
        if (substituted !== undefined) {
          prefix = joined(substituted);
          continue;
        }
        prefix += `${prefix === "" ? "" : "::"}${this.#sourceName()}`;
      }
      this.#substitutable(plain(this.#bounded(prefix)));
    }
    if (prefix === "") this.#fail();
    this.#substitutions.pop();
    return prefix;
  }

  #templateArguments(): string {
    if (!this.#take("I")) this.#fail();
    return `<${this.#argumentList().join(", ")}>`;
  }

  #argumentList(): string[] {
    const list: string[] = [];
    let characters = 0;
    while (!this.#take("E")) {
      characters += list.at(-1)?.length ?? 0;
      if (characters > MAXIMUM_NAME_CHARACTERS) this.#fail();
      if (this.#take("J")) list.push(...this.#argumentList());
      else if (this.#take("L")) list.push(this.#literal());
      else list.push(joined(this.#type()));
    }
    return list;
  }

  #literal(): string {
    if (this.text[this.#position] === "_") this.#fail();
    const type = joined(this.#type());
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
      const qualifiers = this.#match(/[rVK]+/uy);
      if (qualifiers !== undefined) {
        const isFunction = this.#take("F");
        const { before, after } = isFunction
          ? this.#functionType()
          : this.#type();
        const text = [...qualifiers]
          .reverse()
          .map((letter) => QUALIFIERS[letter]!)
          .join("");
        return this.#substitutable(
          isFunction
            ? { before, after: after + text }
            : { before: before + text, after },
        );
      }
      const pointer = this.#oneOf(POINTERS);
      if (pointer !== undefined)
        return this.#substitutable(this.#pointer(pointer));
      if (this.#take("M")) {
        const owner = joined(this.#type());
        return this.#substitutable(this.#pointer(`${owner}::*`));
      }
      if (this.#take("A")) {
        const size = this.#match(/[0-9]*_/uy) ?? this.#fail();
        const { before, after } = this.#type();
        return this.#substitutable({
          before,
          after: this.#bounded(` [${size.slice(0, -1)}]${after.trimStart()}`),
        });
      }
      if (this.#take("F")) return this.#substitutable(this.#functionType());
      const builtin = this.#oneOf(BUILTINS);
      if (builtin !== undefined) return plain(builtin);
      const start = this.#position;
      const name = plain(this.#name());
      return /^S(?:[a-z]|[0-9A-Z]*_)$/u.test(
        this.text.slice(start, this.#position),
      )
        ? (this.#aliased(start) ?? name)
        : this.#substitutable(name);
    });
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

  #functionType(): TypeText {
    if (this.#take("Y")) this.#fail();
    const result = this.#type();
    const parameters: string[] = [];
    while (!this.#take("E")) {
      if (/[RO]E/uy.test(this.text.slice(this.#position, this.#position + 2)))
        this.#fail();
      parameters.push(joined(this.#type()));
    }
    const list =
      parameters.length === 1 && parameters[0] === "void"
        ? ""
        : parameters.join(", ");
    return {
      before: `${result.before} `,
      after: this.#bounded(`(${list})${result.after}`),
    };
  }
}

export const readItaniumTypeName = (encoded: string): string | null =>
  new ItaniumTypeNameReader(encoded.replace(/^\*/u, "")).read();

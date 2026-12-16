import { basename } from "node:path";

/**
 * Whether a script prefix begins with a shebang invoking `node` / `nodejs`.
 * Returns `undefined` when an `env -S` expansion leaves the interpreter
 * unresolved.
 */
export const nodeShebang = (prefix: Buffer): boolean | undefined => {
  if (prefix.toString("latin1", 0, 2) !== "#!") return false;
  const [line = ""] = prefix.toString("latin1", 2).split("\n", 1);
  const [, interpreter = "", operands = ""] =
    /^(\S*)[ \t]*(.*)$/su.exec(line.trim()) ?? [];
  const program =
    basename(interpreter) === "env"
      ? envProgram(operands)
      : { text: interpreter, expands: false };
  if (!program) return program;
  const name = basename(program.text);
  if (/^node(?:js)?$/u.test(name)) return true;
  return program.expands && name.includes("${") ? undefined : false;
};

/** One `env` field, and whether `env -S` expands a `${NAME}` inside it. */
interface EnvField {
  readonly text: string;
  readonly expands: boolean;
}

/** `env` options whose argument is the next field, as in `-u NODE_OPTIONS`. */
const ENV_OPTION_WITH_ARGUMENT = new Set([
  "-a",
  "--argv0",
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-P",
]);

/**
 * The program an `env` shebang runs: the first field that is neither an
 * option, an option's argument, nor a `NAME=value` setting. `-S` takes the
 * rest of the line as one string and splits it as `env` does, so quoted
 * spaces stay inside their field.
 */
const envProgram = (operands: string): EnvField | false | undefined => {
  const fields: EnvField[] = [];
  let rest = operands;
  const next = (): EnvField | undefined => {
    if (fields.length > 0) return fields.pop();
    const [, field, after = ""] = /^[ \t]*([^ \t]+)(.*)$/su.exec(rest) ?? [];
    rest = after;
    return field === undefined ? undefined : { text: field, expands: false };
  };
  let options = true;
  for (let entry = next(); entry !== undefined; entry = next()) {
    const field = entry.text;
    // Both `--` and the first assignment end option parsing. Later fields can
    // still be assignments, but a dash-prefixed program is no longer an option.
    if (!options) {
      if (!field.includes("=")) return entry;
      continue;
    }
    if (field === "--") {
      options = false;
      continue;
    }
    // Short options can be grouped, and an argument-taking option owns either
    // the rest of that field or the next one (for example `-iu NODE_OPTIONS`).
    const shortArgument = /^-[0iv]*[auCP](.*)$/su.exec(field);
    if (ENV_OPTION_WITH_ARGUMENT.has(field) || shortArgument !== null) {
      if ((shortArgument?.[1] ?? "") === "") next();
      continue;
    }
    const nested = fields.length > 0;
    const shortSplit = /^-[0iv]*S(.*)$/su.exec(field)?.[1];
    const attached = shortSplit ?? /^--split-string=(.*)$/su.exec(field)?.[1];
    // A nested bare split option consumes one already-tokenized operand.
    // An explicit --split-string= owns its empty value.
    const separate =
      nested && (shortSplit === "" || field === "--split-string");
    if (attached !== undefined || separate) {
      const operand = separate
        ? next()
        : { text: (attached ?? "") + rest, expands: entry.expands };
      if (operand === undefined) return false;
      // An expansion in an outer split can change the fields of this split.
      if (operand.expands) return undefined;
      const words = splitEnvString(operand.text);
      if (words === undefined) return false;
      if (!nested) rest = "";
      for (const word of words.reverse()) fields.push(word);
      continue;
    }
    if (field.startsWith("-")) continue;
    if (field.includes("=")) {
      options = false;
      continue;
    }
    return entry;
  }
  return false;
};

/** Escapes `env -S` accepts outside single quotes, as GNU coreutils reads them. */
const ENV_SPLIT_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  "#": "#",
  $: "$",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/**
 * Split an `env -S` string on its unquoted spaces and tabs. Single quotes keep
 * text literally but for `\\` and `\'`; double quotes and bare text take the
 * escapes above, `\_` separates fields outside quotes and is a space inside
 * them, `\c` ends the string, and a `#` that starts a field begins a comment.
 * `${NAME}` stays as written: it can only change a value, never which field is
 * the program, so its field is marked as expanding. A string `env` itself
 * rejects, such as an unterminated quote or an unknown escape, runs nothing.
 */
const splitEnvString = (text: string): EnvField[] | undefined => {
  const fields: EnvField[] = [];
  let field: string | null = null;
  let expands = false;
  let quote: "'" | '"' | null = null;
  const end = (): void => {
    if (field !== null) fields.push({ text: field, expands });
    field = null;
    expands = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (quote === "'") {
      const escaped = text[index + 1];
      if (character === "'") quote = null;
      else if (character === "\\" && (escaped === "\\" || escaped === "'")) {
        field += escaped;
        index += 1;
      } else field += character;
      continue;
    }
    if (character === "\\") {
      const escaped = text[index + 1];
      index += 1;
      if (escaped === "c") {
        if (quote !== null) return undefined;
        break;
      }
      if (escaped === "_") {
        if (quote === null) end();
        else field += " ";
        continue;
      }
      const value =
        escaped === undefined ? undefined : ENV_SPLIT_ESCAPES[escaped];
      if (value === undefined) return undefined;
      field = (field ?? "") + value;
      continue;
    }
    if (character === "$" && text[index + 1] === "{") expands = true;
    if (quote === '"') {
      if (character === '"') quote = null;
      else field += character;
      continue;
    }
    if (character === " " || character === "\t") end();
    else if (character === "#" && field === null) break;
    else if (character === "'" || character === '"') {
      quote = character;
      field ??= "";
    } else field = (field ?? "") + character;
  }
  if (quote !== null) return undefined;
  end();
  return fields;
};

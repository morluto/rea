import { basename } from "node:path";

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

interface EnvField {
  readonly text: string;
  readonly expands: boolean;
}

const ENV_OPTION_WITH_ARGUMENT = new Set([
  "-a",
  "--argv0",
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-P",
]);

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
    if (!options) {
      if (!field.includes("=")) return entry;
      continue;
    }
    if (field === "--") {
      options = false;
      continue;
    }
    const shortArgument = /^-[0iv]*[auCP](.*)$/su.exec(field);
    if (ENV_OPTION_WITH_ARGUMENT.has(field) || shortArgument !== null) {
      if ((shortArgument?.[1] ?? "") === "") next();
      continue;
    }
    const nested = fields.length > 0;
    const shortSplit = /^-[0iv]*S(.*)$/su.exec(field)?.[1];
    const attached = shortSplit ?? /^--split-string=(.*)$/su.exec(field)?.[1];
    const separate =
      nested && (shortSplit === "" || field === "--split-string");
    if (attached !== undefined || separate) {
      const operand = separate
        ? next()
        : { text: (attached ?? "") + rest, expands: entry.expands };
      if (operand === undefined) return false;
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

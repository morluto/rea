import type { SwfAbc } from "./formatMetadata/swfMetadata.js";
import { AbcCursor } from "./swfAbcCursor.js";
import {
  ScriptStop,
  scriptIdentifier,
  type ScriptExpressions,
} from "./swfScriptExpressions.js";

type Decoded = Extract<SwfAbc, { status: "decoded" }>;

export type PublicName = number | "multiname" | null;

export interface ClassExport {
  owner: number;
  index: number;
  definition: Decoded["classes"][number];
  names: ReadonlyMap<string, PublicName>;
}

export const scriptClass = (
  rows: Decoded["classes"][number]["class_traits"],
  classes: Decoded["classes"],
  names: ReadonlyMap<string, PublicName>,
  opaqueClasses: ReadonlySet<number>,
  owner: number,
): ClassExport | null => {
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row?.kind !== "class" ||
    row.class_index === null ||
    opaqueClasses.has(row.class_index)
  )
    return null;
  const definition = classes[row.class_index];
  return definition && row.name !== null && row.name === definition.name
    ? { index: row.class_index, definition, names, owner }
    : null;
};

interface ExportLimits {
  maxStack: number;
  scopeLimit: number;
  initialScope?: number;
  parameterNames?: readonly (string | null)[];
  methodCount?: number;
}

const staticFunctions = (
  cursor: AbcCursor,
  source: ScriptExpressions,
  { definition, names, owner }: ClassExport,
  { maxStack, methodCount }: ExportLimits,
  lexical: (text: string) => string,
  strings: readonly string[],
) => {
  cursor.skipDebug(strings);
  if (cursor.reader.bytes[cursor.offset] !== 0x2a) return [];
  const shadows = (name: string | null) =>
    name === "AVM2" || name === "Function";
  if (
    methodCount === undefined ||
    typeof names.get("Function") !== "number" ||
    definition.name?.split(".").some(shadows)
  )
    throw new ScriptStop("unsupported", cursor.offset);
  const fields = new Map<number, string | null>();
  source.budget.charge(
    definition.class_traits.length * 16,
    () => new ScriptStop("limited", cursor.offset),
  );
  for (const trait of definition.class_traits) {
    if (shadows(trait.name)) throw new ScriptStop("unsupported", cursor.offset);
    const id = trait.name && names.get(trait.name);
    if (typeof id !== "number") continue;
    fields.set(
      id,
      !fields.has(id) &&
        trait.kind === "slot" &&
        trait.declared_type === "Function" &&
        trait.default_value === undefined
        ? trait.name
        : null,
    );
  }
  const lines: string[] = [];
  while (cursor.reader.bytes[cursor.offset] === 0x2a) {
    const dup = cursor.offset++;
    if (maxStack < 3) throw new ScriptStop("malformed", dup);
    const offset = cursor.offset;
    if (cursor.byte() !== 0x40) throw new ScriptStop("unsupported", offset);
    const method = cursor.uint();
    if (maxStack < 4 || method >= methodCount)
      throw new ScriptStop("malformed", offset);
    if (
      method === owner ||
      method === definition.class_initializer ||
      method === definition.instance_initializer ||
      cursor.byte() !== 0x68
    )
      throw new ScriptStop("unsupported", offset);
    source.offset = cursor.offset - 1;
    const id = cursor.uint();
    const name = fields.get(id);
    if (!name) throw new ScriptStop("unsupported", source.offset);
    fields.delete(id);
    const slot = scriptIdentifier(name, source.offset);
    const line = `  static var ${slot}:Function = ${lexical("AVM2")}.newfunction(${method});`;
    source.charge(line);
    lines.push(line);
    cursor.skipDebug(strings);
  }
  return lines;
};

export const classDeclaration = (
  input: AbcCursor,
  source: ScriptExpressions,
  record: ClassExport,
  limits: ExportLimits,
  lexical: (text: string) => string,
  strings: readonly string[],
): boolean => {
  const { index, definition, names } = record;
  const bytes = input.reader.bytes;
  if (bytes[0] !== 0xd0 || bytes[1] !== 0x30 || limits.parameterNames?.length)
    return false;
  const cursor = new AbcCursor(input.reader);
  cursor.offset = 2;
  cursor.skipDebug(strings);
  const receiver = cursor.byte();
  if (receiver === 0x65) {
    if (cursor.byte() !== 0 || limits.initialScope !== 0) return false;
  } else if (receiver !== 0x64) return false;
  const setup = cursor.offset;
  const { name, base, interfaces, is_sealed, is_final } = definition;
  const isInterface = definition.kind === "interface";
  if (!name || !names.get(name) || (is_final && !is_sealed)) return false;
  if (isInterface) {
    if (base !== null || is_final || !is_sealed || cursor.byte() !== 0x20)
      return false;
  } else {
    const id = base && names.get(base);
    if (
      typeof id !== "number" ||
      base === name ||
      cursor.byte() !== 0x60 ||
      cursor.uint() !== id
    )
      return false;
    const offset = cursor.offset;
    const op = cursor.byte();
    if (op === 0x2a) {
      if (limits.maxStack < 3) throw new ScriptStop("malformed", offset);
      if (cursor.byte() !== 0x30) return false;
    } else if (op !== 0x30 || cursor.byte() !== 0x60 || cursor.uint() !== id)
      return false;
  }
  if (cursor.byte() !== 0x58 || cursor.uint() !== index) return false;
  const functions = isInterface
    ? []
    : staticFunctions(cursor, source, record, limits, lexical, strings);
  if (
    (!isInterface && cursor.byte() !== 0x1d) ||
    cursor.byte() !== 0x68 ||
    cursor.uint() !== names.get(name)
  )
    return false;
  cursor.skipDebug(strings);
  const start = cursor.offset;
  const next = cursor.byte();
  if (
    bytes.at(-1) !== 0x47 ||
    (next !== 0x47 && (isInterface || next !== 0x60))
  )
    return false;
  if (limits.maxStack < 2 || limits.scopeLimit < (isInterface ? 1 : 2))
    throw new ScriptStop("malformed", setup);
  const seen = new Set<string>();
  const identifier = (text: string | null) => {
    if (!text || !names.get(text) || seen.has(text))
      throw new ScriptStop("unsupported", setup);
    source.charge(text);
    seen.add(text);
    for (const part of text.split(".")) scriptIdentifier(part, setup);
    return lexical(text);
  };
  const modifier = is_final ? "final " : is_sealed ? "" : "dynamic ";
  let header =
    (isInterface ? "interface " : modifier + "class ") + identifier(name);
  if (base) header += " extends " + identifier(base);
  if (interfaces.length)
    header +=
      (isInterface ? " extends " : " implements ") +
      interfaces.map(identifier).join(", ");
  if (functions.length) header += " {\n" + functions.join("\n") + "\n}";
  source.emit(header);
  input.offset = start;
  return true;
};

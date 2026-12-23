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
  index: number;
  definition: Decoded["classes"][number];
  names: ReadonlyMap<string, PublicName>;
}

export const scriptClass = (
  rows: Decoded["classes"][number]["class_traits"],
  classes: Decoded["classes"],
  names: ReadonlyMap<string, PublicName>,
  opaqueClasses: ReadonlySet<number>,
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
    ? { index: row.class_index, definition, names }
    : null;
};

export const classDeclaration = (
  input: AbcCursor,
  source: ScriptExpressions,
  { index, definition, names }: ClassExport,
  limits: {
    maxStack: number;
    scopeLimit: number;
    parameterNames?: readonly (string | null)[];
  },
  lexical: (text: string) => string,
): boolean => {
  const bytes = input.reader.bytes;
  if (
    bytes[0] !== 0xd0 ||
    bytes[1] !== 0x30 ||
    bytes[2] !== 0x64 ||
    limits.parameterNames?.length
  )
    return false;
  const cursor = new AbcCursor(input.reader);
  cursor.offset = 3;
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
      cursor.uint() !== id ||
      cursor.byte() !== 0x30 ||
      cursor.byte() !== 0x60 ||
      cursor.uint() !== id
    )
      return false;
  }
  if (
    cursor.byte() !== 0x58 ||
    cursor.uint() !== index ||
    (!isInterface && cursor.byte() !== 0x1d) ||
    cursor.byte() !== 0x68 ||
    cursor.uint() !== names.get(name)
  )
    return false;
  const start = cursor.offset;
  const next = cursor.byte();
  if (
    bytes.at(-1) !== 0x47 ||
    (next !== 0x47 && (isInterface || next !== 0x60))
  )
    return false;
  if (limits.maxStack < 2 || limits.scopeLimit < (isInterface ? 1 : 2))
    throw new ScriptStop("malformed", 3);
  const seen = new Set<string>();
  const identifier = (text: string | null) => {
    if (!text || !names.get(text) || seen.has(text))
      throw new ScriptStop("unsupported", 3);
    source.charge(text);
    seen.add(text);
    for (const part of text.split(".")) scriptIdentifier(part, 3);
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
  source.emit(header);
  input.offset = start;
  return true;
};

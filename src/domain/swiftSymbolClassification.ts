const LEGACY_CATEGORIES = [
  ["_TtC", "classes"],
  ["_TtV", "structs"],
  ["_TtO", "enums"],
  ["_TtP", "protocols"],
  ["_TtE", "extensions"],
] as const;

export type SwiftTypeCategory = (typeof LEGACY_CATEGORIES)[number][1] | "other";

const NOMINAL_CATEGORIES: ReadonlyMap<string, SwiftTypeCategory> = new Map([
  ["C", "classes"],
  ["V", "structs"],
  ["O", "enums"],
  ["P", "protocols"],
]);

export const classifySwiftSymbol = (
  name: string,
):
  | {
      readonly category: SwiftTypeCategory | null;
      readonly protocolIdentity: boolean;
    }
  | undefined => {
  const prefix = /^_?(?:\$[sS]|_T0)/u.exec(name);
  if (prefix === null) {
    if (!name.startsWith("_Tt")) return undefined;
    return {
      category:
        LEGACY_CATEGORIES.find(([prefix]) => name.startsWith(prefix))?.[1] ??
        null,
      protocolIdentity: name.startsWith("_TtP"),
    };
  }
  const mangling = name.slice(prefix[0].length);
  let offset = identifierEnd(mangling, 0);
  if (offset === undefined) return { category: null, protocolIdentity: false };
  let category: SwiftTypeCategory | null = null;
  let protocolIdentity = false;
  for (;;) {
    const end = identifierEnd(mangling, offset);
    if (end === undefined) {
      protocolIdentity =
        category === "protocols" && mangling.slice(offset) === "Mp";
      if (mangling.charAt(offset) === "0" || mangling.startsWith("AA", offset))
        category = null;
      break;
    }
    const kindOffset = filePrivateDiscriminatorEnd(mangling, end) ?? end;
    const kind = mangling.charAt(kindOffset);
    const nominal = NOMINAL_CATEGORIES.get(kind);
    if (nominal === undefined) {
      if (mangling.slice(kindOffset) === "Mp") {
        category = "protocols";
        protocolIdentity = true;
      } else if (kind === "E" && category !== null) category = "extensions";
      break;
    }
    category = nominal;
    offset = kindOffset + 1;
  }
  return { category, protocolIdentity };
};

const SWIFT_MANGLING_PREFIXES = [
  "_T0",
  "$S",
  "_$S",
  "$s",
  "_$s",
  "@__swiftmacro_",
  "$e",
  "_$e",
] as const;

export const isSwiftMangledSymbolName = (name: string): boolean =>
  SWIFT_MANGLING_PREFIXES.some((prefix) => name.startsWith(prefix));

/**
 * A Swift symbol carries either a demangler mangling or a name the category
 * decoder already accepts, including visible runtime class names (`_Tt…`) and
 * the optional leading underscore of legacy encodings (`__T0…`). Whether the
 * nominal category can be decoded is a separate question, so it must not decide
 * whether the symbol is Swift at all.
 */
export const isSwiftSymbolName = (name: string): boolean =>
  isSwiftMangledSymbolName(name) || classifySwiftSymbol(name) !== undefined;

const identifierEnd = (
  mangling: string,
  offset: number,
  initial?: "_",
): number | undefined => {
  const lengthToken = /^[1-9][0-9]*/u.exec(mangling.slice(offset))?.[0];
  if (lengthToken === undefined) return undefined;
  const start = offset + lengthToken.length;
  if (initial !== undefined && mangling.charAt(start) !== initial)
    return undefined;
  const end = start + Number(lengthToken);
  if (
    !Number.isSafeInteger(end) ||
    end > mangling.length ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(mangling.slice(start, end))
  )
    return undefined;
  return end;
};

const filePrivateDiscriminatorEnd = (
  mangling: string,
  offset: number,
): number | undefined => {
  const end = identifierEnd(mangling, offset, "_");
  if (end === undefined || !mangling.startsWith("LL", end)) return undefined;
  return end + 2;
};

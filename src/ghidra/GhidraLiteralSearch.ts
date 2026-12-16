import type { JsonValue } from "../domain/jsonValue.js";
import {
  literalSubstringPredicate,
  matchProcedureNames,
} from "../domain/analysisSearch.js";

export const GHIDRA_LITERAL_CANDIDATES_LIMITATION =
  "For this case-insensitive literal search, raw_result contains Ghidra's candidate rows before REA's Unicode-aware filtering; normalized_result contains the matches.";

const asciiFoldEquivalent = (
  character: string,
  equivalents: Map<string, string | null>,
): string | null => {
  if (character.charCodeAt(0) < 128) return character.toLowerCase();
  let equivalent = equivalents.get(character);
  if (equivalent === undefined) {
    const matches = literalSubstringPredicate(character, false);
    equivalent = null;
    for (let ascii = 0; ascii < 128; ascii++) {
      const value = String.fromCharCode(ascii);
      if (matches(value)) {
        equivalent = value.toLowerCase();
        break;
      }
    }
    equivalents.set(character, equivalent);
  }
  return equivalent;
};

export const ghidraAsciiLiteralCandidate = (pattern: string): string | null => {
  const equivalents = new Map<string, string | null>();
  let candidate = "";
  for (const character of pattern) {
    const equivalent = asciiFoldEquivalent(character, equivalents);
    if (equivalent === null) return null;
    candidate += equivalent;
  }
  return candidate;
};

export const ghidraAsciiLiteralSubstring = (pattern: string): string | null => {
  const equivalents = new Map<string, string | null>();
  let best = "";
  let current = "";
  for (const character of pattern) {
    const equivalent = asciiFoldEquivalent(character, equivalents);
    if (equivalent === null) {
      if (current.length > best.length) best = current;
      current = "";
    } else {
      current += equivalent;
    }
  }
  if (current.length > best.length) best = current;
  return best.length > 0 ? best : null;
};

export const filterGhidraLiteralCandidates = (
  value: JsonValue,
  pattern: string,
): { readonly value: JsonValue; readonly narrowed: boolean } => {
  if (!Array.isArray(value)) return { value, narrowed: false };
  const matches = literalSubstringPredicate(pattern, false);
  let narrowed = false;
  const filtered = value.flatMap((item) => {
    if (
      item === null ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.value !== "string"
    )
      return [item];
    const { matched_aliases: aliases, ...row } = item;
    const candidates = Array.isArray(aliases) ? aliases : [];
    if (
      !candidates.every((alias): alias is string => typeof alias === "string")
    )
      return [item];
    const matched = matchProcedureNames(
      { ...row, value: item.value },
      candidates,
      matches,
    );
    if (matched === undefined) {
      narrowed = true;
      return [];
    }
    if ((matched.matched_aliases?.length ?? 0) !== candidates.length)
      narrowed = true;
    return [matched];
  });
  return narrowed ? { value: filtered, narrowed } : { value, narrowed };
};

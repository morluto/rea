import {
  compareUnicodeCodePoints as compare,
  compositeKey,
} from "../unicodeCodePointOrder.js";

const FIXED_LENGTH_MINIMUM = 8;

const SPELLED_LENGTH_LIMIT = 128;

export const identifierCharacterClasses = (text: string): Set<string> => {
  const classes = new Set<string>();
  for (const character of text)
    classes.add(
      character >= "0" && character <= "9"
        ? "0"
        : character >= "a" && character <= "z"
          ? "a"
          : character >= "A" && character <= "Z"
            ? "A"
            : character,
    );
  return classes;
};

const characterClasses = (text: string): string | undefined =>
  text.length > SPELLED_LENGTH_LIMIT
    ? undefined
    : [...identifierCharacterClasses(text)].sort(compare).join("");

const shapeOf = (length: number, classes: string): string =>
  compositeKey([length, classes]);

export interface SpellingSummary {
  readonly shapes: ReadonlySet<string>;
  readonly family:
    | { readonly length: number; readonly classes: ReadonlySet<string> }
    | undefined;
}

export const spellingSummary = (
  observed: Iterable<string>,
): SpellingSummary => {
  const shapes = new Set<string>();
  const lengths = new Set<number>();
  const classes = new Set<string>();
  for (const value of observed) {
    lengths.add(value.length);
    const kinds = characterClasses(value);
    if (kinds === undefined) continue;
    shapes.add(shapeOf(value.length, kinds));
    for (const kind of kinds) classes.add(kind);
  }
  const [length] = lengths;
  return {
    shapes,
    family:
      lengths.size === 1 &&
      length! >= FIXED_LENGTH_MINIMUM &&
      length! <= SPELLED_LENGTH_LIMIT
        ? { length: length!, classes }
        : undefined,
  };
};

export const spelledLikeObserved = (
  value: string,
  observed: SpellingSummary,
): boolean => {
  const classes = characterClasses(value);
  if (classes === undefined) return false;
  const { family } = observed;
  if (
    family !== undefined &&
    value.length === family.length &&
    [...classes].every((kind) => family.classes.has(kind))
  )
    return true;
  return (
    /\d/u.test(value) && observed.shapes.has(shapeOf(value.length, classes))
  );
};

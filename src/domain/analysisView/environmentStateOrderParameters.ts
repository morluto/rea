import { identifierWords } from "./environmentStateWords.js";
export const SORT: ReadonlySet<string> = new Set([
  "order",
  "orderby",
  "order_by",
  "ordering",
  "sort",
  "sortby",
  "sort_by",
]);
export const DIRECTION: ReadonlySet<string> = new Set([
  "dir",
  "direction",
  "order",
  "orderdirection",
  "order_direction",
  "sortdir",
  "sort_dir",
  "sortorder",
  "sort_order",
]);

const compactNames = (names: readonly string[]) =>
  new Set(names.map((name) => name.replaceAll("_", "")));

const ORDER_NAMES = compactNames([...SORT, ...DIRECTION]);
const ORDER_STARTS = new Set([
  "order",
  "ordering",
  "sort",
  "sorter",
  "sorters",
  "sorts",
]);
const ORDER_WORDS = new Set([
  "asc",
  "by",
  "column",
  "desc",
  "dir",
  "direction",
  "field",
  "key",
  "mode",
  "order",
  "type",
]);

const DIRECTION_NAMES = compactNames([...DIRECTION]);
const DIRECTION_ONLY = compactNames(
  [...DIRECTION].filter((name) => !SORT.has(name)),
);

const orderName = (name: string) => {
  const words = identifierWords(name.replace(/\[[^\]]*\]/gu, ""));
  const joined = words.join("");
  const last = words.at(-1);
  const reverse = words.length === 1 && last === "reverse";
  return {
    joined,
    applies:
      reverse ||
      ORDER_NAMES.has(joined) ||
      (ORDER_STARTS.has(words[0] ?? "") &&
        words.slice(1).every((word) => ORDER_WORDS.has(word))),
    directionOnly:
      name === "_order" ||
      /^(?:sort|sorters)\[\d+\]\[(?:dir|direction)\]$/iu.test(name) ||
      DIRECTION_ONLY.has(joined) ||
      last === "dir" ||
      last === "direction" ||
      reverse,
  };
};

export const appliesOrder = (name: string): boolean => orderName(name).applies;

export const namesDirection = (name: string): boolean =>
  orderName(name).directionOnly;

export const directionOf = (value: string): "asc" | "desc" | undefined => {
  const lower = value.toLowerCase();
  if (lower === "asc" || lower === "ascending") return "asc";
  if (lower === "desc" || lower === "descending") return "desc";
  return undefined;
};

export const orderRole = (
  name: string,
  value: string,
): "sort" | "direction" | "none" | undefined => {
  const { applies, directionOnly, joined } = orderName(name);
  if (!applies) return undefined;
  if (directionOnly || DIRECTION_NAMES.has(joined))
    if (directionOf(value) !== undefined) return "direction";
  if (!directionOnly) return "sort";
  return name.toLowerCase() === "reverse" &&
    !["", "0", "false"].includes(value.toLowerCase())
    ? "none"
    : undefined;
};

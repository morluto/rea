import { identifierWords } from "./environmentStateWords.js";
/** Parameter names a list query reads as the field it sorts by. */
export const SORT: ReadonlySet<string> = new Set([
  "order",
  "orderby",
  "order_by",
  "ordering",
  "sort",
  "sortby",
  "sort_by",
]);
/** Parameter names a list query reads as the direction it sorts in, given `asc` or `desc`. */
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

/** Sort and direction names with their separators dropped, as `order_by` is spelled `orderBy` too. */
const ORDER_NAMES = compactNames([...SORT, ...DIRECTION]);
/** Words that open a name asking for an order. */
const ORDER_STARTS = new Set([
  "order",
  "ordering",
  "sort",
  "sorter",
  "sorters",
  "sorts",
]);
/** Words that may follow them in such a name: `sort-column`, `sortKey`. */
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

/** Direction names with their separators dropped, and those of them that name no sort field. */
const DIRECTION_NAMES = compactNames([...DIRECTION]);
const DIRECTION_ONLY = compactNames(
  [...DIRECTION].filter((name) => !SORT.has(name)),
);

/** A parameter name's words and roles, with bracketed parts dropped. */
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
      DIRECTION_ONLY.has(joined) ||
      last === "dir" ||
      last === "direction" ||
      reverse,
  };
};

/** Whether a query parameter asks for an order, in any common spelling: `sort[0][field]`, `_sort`, `sort-direction`, `sortKey`, `orderBy`, `reverse`. */
export const appliesOrder = (name: string): boolean => orderName(name).applies;

/** Whether a parameter names only the direction of an order, as `dir`, `sortDirection`, `reverse` or json-server's `_order` beside `_sort` do, not the field it sorts by. */
export const namesDirection = (name: string): boolean =>
  orderName(name).directionOnly;

/** The direction a value names, `asc` or `desc`, in short or long spelling. */
export const directionOf = (value: string): "asc" | "desc" | undefined => {
  const lower = value.toLowerCase();
  if (lower === "asc" || lower === "ascending") return "asc";
  if (lower === "desc" || lower === "descending") return "desc";
  return undefined;
};

/**
 * The role a parameter asking for an order plays given a value: the field to sort by, a direction given
 * one, or `none` for a reversal it cannot apply; undefined for any other parameter, and for a direction
 * name given no direction, which is an ordinary parameter. An order parameter is never without effect.
 */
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

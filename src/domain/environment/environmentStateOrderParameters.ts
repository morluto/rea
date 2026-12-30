import { identifierWords } from "./environmentStateWords.js";

const SORT_NAMES = new Set(["orderby", "ordering", "sort", "sortby"]);
const DIRECTION_NAMES = new Set([
  "dir",
  "direction",
  "orderdirection",
  "sortdir",
  "sortorder",
]);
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

const orderName = (name: string) => {
  const words = identifierWords(name.replace(/\[[^\]]*\]/gu, ""));
  const joined = words.join("");
  const last = words.at(-1);
  if (joined === "order") return name === "_order" ? "direction" : "either";
  if (DIRECTION_NAMES.has(joined) || (words.length === 1 && last === "reverse"))
    return "direction";
  const compound =
    ORDER_STARTS.has(words[0] ?? "") &&
    words.slice(1).every((word) => ORDER_WORDS.has(word));
  if (!SORT_NAMES.has(joined) && !compound) return undefined;
  return last === "dir" ||
    last === "direction" ||
    /^(?:sort|sorters)\[\d+\]\[(?:dir|direction)\]$/iu.test(name)
    ? "direction"
    : "sort";
};

export const appliesOrder = (name: string): boolean =>
  orderName(name) !== undefined;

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
  const role = orderName(name);
  if (role === undefined) return undefined;
  if (role !== "sort" && directionOf(value) !== undefined) return "direction";
  if (role !== "direction") return "sort";
  return name.toLowerCase() === "reverse" &&
    !["", "0", "false"].includes(value.toLowerCase())
    ? "none"
    : undefined;
};

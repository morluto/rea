import {
  iterateUrlQueryParameters,
  parseUrlQueryParameterNames,
} from "../recordedTransportUrl.js";

const PAGE_SIZE_PARAMETERS = new Set([
  "limit",
  "max_results",
  "maxresults",
  "maxsize",
  "per_page",
  "perpage",
  "page_size",
  "pagesize",
  "size",
]);

const PAGE_POSITION_PARAMETERS = new Set(["offset", "start", "_start", "page"]);

const PAGING_PARAMETERS = new Set([
  ...PAGE_SIZE_PARAMETERS,
  ...PAGE_POSITION_PARAMETERS,
  "_end",
]);

export const isPagingParameter = (name: string): boolean =>
  PAGING_PARAMETERS.has(name.toLowerCase());

export const pagesOnly = (query: string | undefined): boolean =>
  query === undefined ||
  [...parseUrlQueryParameterNames(query)].every(isPagingParameter);

export const startsAtBeginning = (query: string | undefined): boolean => {
  if (!pagesOnly(query)) return false;
  for (const [name, value] of iterateUrlQueryParameters(query ?? "")) {
    const number = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number)) return false;
    if (PAGE_POSITION_PARAMETERS.has(name.toLowerCase()) && number !== 0)
      return false;
  }
  return true;
};

export const pageBound = (
  query: string | undefined,
  recorded: number,
): number | undefined => {
  const unboundedZero = recorded > 0;
  let size = Infinity;
  const range = { start: 0, end: Infinity };
  let unsafeNumber = false;
  for (const [name, value] of iterateUrlQueryParameters(query ?? "")) {
    const key = name.toLowerCase();
    if (!/^\d+$/u.test(value)) continue;
    const number = Number(value);
    if (!Number.isSafeInteger(number)) {
      unsafeNumber = true;
      continue;
    }
    if (PAGE_SIZE_PARAMETERS.has(key)) {
      if (number > 0 || !unboundedZero) size = Math.min(size, number);
    } else if (key === "_start") range.start = number;
    else if (key === "_end") range.end = number;
  }
  if (unsafeNumber) return undefined;
  const width = Math.min(size, Math.max(range.end - range.start, 0));
  return Number.isFinite(width) ? width : undefined;
};

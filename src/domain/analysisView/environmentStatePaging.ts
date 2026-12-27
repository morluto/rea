import {
  iterateUrlQueryParameters,
  parseUrlQueryParameterNames,
} from "../recordedTransportUrl.js";
import { pagingRole } from "./environmentStateListQuery.js";

export const isPagingParameter = (name: string): boolean =>
  pagingRole(name) !== undefined || name.toLowerCase() === "_end";

export const pagesOnly = (query: string | undefined): boolean =>
  query === undefined ||
  [...parseUrlQueryParameterNames(query)].every(isPagingParameter);

export const startsAtBeginning = (query: string | undefined): boolean => {
  if (!pagesOnly(query)) return false;
  for (const [name, value] of iterateUrlQueryParameters(query ?? "")) {
    const number = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number)) return false;
    const role = pagingRole(name);
    if ((role === "offset" || role === "page") && number !== 0) return false;
  }
  return true;
};

export const pageBound = (
  query: string | undefined,
  recorded: number,
): number | undefined => {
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
    if (pagingRole(key) === "limit") {
      if (number >= recorded) size = Math.min(size, number);
    } else if (key === "_start") range.start = number;
    else if (key === "_end") range.end = number;
  }
  if (unsafeNumber) return undefined;
  const rangeWidth = Math.max(range.end - range.start, 0);
  const width = rangeWidth >= recorded ? Math.min(size, rangeWidth) : size;
  return Number.isFinite(width) ? width : undefined;
};

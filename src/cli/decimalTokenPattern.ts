import { z } from "zod";

const digits = (count: number): string =>
  count === 0 ? "" : count === 1 ? "[0-9]" : `[0-9]{${count}}`;

const digitRange = (low: number, high: number): string =>
  low === high ? String(low) : `[${low}-${high}]`;

const sameWidthRange = (low: string, high: string): string => {
  if (low === high) return low;
  const width = low.length;
  if (low === "0".repeat(width) && high === "9".repeat(width))
    return digits(width);
  const first = Number(low[0]);
  const last = Number(high[0]);
  if (width === 1) return digitRange(first, last);
  if (
    low.slice(1) === "0".repeat(width - 1) &&
    high.slice(1) === "9".repeat(width - 1)
  )
    return `${digitRange(first, last)}${digits(width - 1)}`;
  if (first === last)
    return `${first}${sameWidthRange(low.slice(1), high.slice(1))}`;
  const branches = [
    `${first}${sameWidthRange(low.slice(1), "9".repeat(width - 1))}`,
  ];
  if (first + 1 <= last - 1)
    branches.push(`${digitRange(first + 1, last - 1)}${digits(width - 1)}`);
  branches.push(
    `${last}${sameWidthRange("0".repeat(width - 1), high.slice(1))}`,
  );
  return `(?:${branches.join("|")})`;
};

const openEndedPattern = (minimum: number): string => {
  if (minimum === 0) return "^[0-9]+$";
  const low = String(minimum);
  const atFloorWidth = sameWidthRange(low, "9".repeat(low.length));
  return `^0*(?:${atFloorWidth}|[1-9][0-9]{${String(low.length)},})$`;
};

export const decimalTokenPattern = (domain: z.ZodNumber): string => {
  let minimum =
    domain.minValue !== null && domain.minValue > 0
      ? Math.ceil(domain.minValue)
      : 0;
  let maximum =
    domain.maxValue !== null && domain.maxValue < Infinity
      ? Math.floor(domain.maxValue)
      : Infinity;
  for (const check of domain._zod.def.checks ?? []) {
    const def = check._zod.def as {
      readonly check?: string;
      readonly value?: unknown;
      readonly inclusive?: boolean;
    };
    if (typeof def.value !== "number") continue;
    if (def.check === "greater_than") {
      minimum = Math.max(
        minimum,
        def.inclusive === false
          ? Math.floor(def.value) + 1
          : Math.ceil(def.value),
      );
    } else if (def.check === "less_than") {
      maximum = Math.min(
        maximum,
        def.inclusive === false
          ? Math.ceil(def.value) - 1
          : Math.floor(def.value),
      );
    }
  }
  if (!Number.isSafeInteger(minimum)) return "^[0-9]+$";
  if (maximum === Infinity) return openEndedPattern(minimum);
  if (!Number.isSafeInteger(maximum)) return "^[0-9]+$";
  if (minimum > maximum) return "^(?!)$";
  const low = String(minimum);
  const high = String(maximum);
  const branches: string[] = [];
  for (let width = low.length; width <= high.length; width++) {
    branches.push(
      sameWidthRange(
        width === low.length ? low : `1${"0".repeat(width - 1)}`,
        width === high.length ? high : "9".repeat(width),
      ),
    );
  }
  return `^0*(?:${branches.join("|")})$`;
};

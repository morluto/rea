/** Text form of a numeric value that keeps the negative sign of -0. */
export const floatingPointText = (value: number | bigint): string =>
  Object.is(value, -0) ? "-0" : String(value);

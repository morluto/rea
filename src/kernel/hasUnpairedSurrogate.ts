const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

export const isHighSurrogate = (unit: number): boolean =>
  unit >= 0xd800 && unit <= 0xdbff;

export const isLowSurrogate = (unit: number): boolean =>
  unit >= 0xdc00 && unit <= 0xdfff;

export const splitsSurrogatePair = (text: string, offset: number): boolean =>
  offset > 0 &&
  offset < text.length &&
  isHighSurrogate(text.charCodeAt(offset - 1)) &&
  isLowSurrogate(text.charCodeAt(offset));

export const hasUnpairedSurrogate = (value: string): boolean =>
  UNPAIRED_SURROGATE.test(value);

export const unpairedSurrogateIndex = (value: string): number =>
  value.search(UNPAIRED_SURROGATE);

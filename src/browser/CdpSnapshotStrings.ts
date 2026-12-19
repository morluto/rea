import { numberValue } from "./CdpCaptureValues.js";

const CDP_EMPTY_STRING_INDEX = -1;

export const cdpSnapshotString = (
  strings: readonly (string | undefined)[],
  index: unknown,
): string | undefined => {
  const integer = numberValue(index);
  if (integer === undefined || !Number.isSafeInteger(integer) || integer < 0)
    return undefined;
  return strings[integer];
};

export const cdpSnapshotValueString = (
  strings: readonly (string | undefined)[],
  index: unknown,
): string | undefined =>
  numberValue(index) === CDP_EMPTY_STRING_INDEX
    ? ""
    : cdpSnapshotString(strings, index);

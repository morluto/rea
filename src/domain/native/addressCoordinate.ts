import { OBSERVED_NATIVE_ADDRESS_PATTERN } from "./nativeAddress.js";

export interface NativeAddressCoordinate {
  readonly space: string | null;
  readonly offset: bigint;
}

export const addressCoordinate = (
  value: string,
): NativeAddressCoordinate | null => {
  if (typeof value !== "string" || !OBSERVED_NATIVE_ADDRESS_PATTERN.test(value))
    return null;
  const separator = value.lastIndexOf(":") + 1;
  return {
    space: separator === 0 ? null : value.slice(0, separator - 1),
    offset: BigInt(value.slice(separator)),
  };
};

export const addressDistance = (start: string, end: string): number | null => {
  const left = addressCoordinate(start);
  const right = addressCoordinate(end);
  if (left === null || right === null || left.space !== right.space)
    return null;
  const distance = right.offset - left.offset;
  if (distance < 0n || distance > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(distance);
};

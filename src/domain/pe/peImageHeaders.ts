import { malformedInput } from "../parseFailure.js";
import { isSafeByteRange } from "../../kernel/isSafeByteRange.js";

/** The bytes violate the PE structure this parser admits. */
export const peFailure = (message: string): never => {
  throw malformedInput("pe", message);
};

export const requirePeExtent = (
  fileSize: number,
  offset: number,
  length: number,
): void => {
  if (!isSafeByteRange(offset, length) || offset > fileSize - length)
    peFailure(
      `PE range ${String(offset)} + ${String(length)} leaves the artifact.`,
    );
};

export type PeRangeReader = (
  offset: number,
  bytes: number,
) => Promise<Buffer | undefined>;

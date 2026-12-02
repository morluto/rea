import { assertArtifactReadActive } from "../resources/index.js";
import {
  BinaryFormatFailure,
  BinaryResourceFailure,
} from "../domain/binaryContainer.js";
import { decodeLz4BlockWithin } from "../domain/compression/lz4Block.js";
/**
 * Raw LZ4 blocks (CUDA's 0x2000 mode, UnityFS blocks); not an LZ4 frame
 * decoder. `maximumBytes` is the caller's decoded-output budget.
 */
export const decodeLz4Block = async (
  input: Buffer,
  expected: number,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  if (
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    expected > maximumBytes
  )
    throw new BinaryResourceFailure(
      "structure",
      maximumBytes,
      "LZ4 decoded length exceeds the object budget",
    );
  const output = await decodeLz4BlockWithin(input, expected, () =>
    assertArtifactReadActive(signal),
  );
  if (output.length !== expected)
    throw new BinaryFormatFailure(
      "malformed",
      "LZ4 decoded length disagrees with its declaration",
    );
  return output;
};

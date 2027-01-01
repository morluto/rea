import { assertArtifactReadActive } from "../resources/index.js";
import {
  BinaryResourceFailure,
  rejectMalformedBinary as rejectLz4,
} from "../domain/binaryContainer.js";
import { decodeLz4BlockWithin } from "../domain/compression/lz4Block.js";

export const decodeLz4Block = async (
  input: Buffer,
  expected: number,
  maximumBytes: number,
  signal?: AbortSignal,
  { prefix = false }: { readonly prefix?: boolean } = {},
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
  assertArtifactReadActive(signal);
  const output = await decodeLz4BlockWithin(
    input,
    expected,
    () => assertArtifactReadActive(signal),
    prefix,
  );
  if (output.length !== expected)
    rejectLz4("LZ4 decoded length disagrees with its declaration");
  assertArtifactReadActive(signal);
  return output;
};
